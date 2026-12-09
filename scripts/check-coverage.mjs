#!/usr/bin/env node
// Coverage regression gate (#403): issue #374 made `npm run test:coverage`
// informational; this script turns it into a policy. It runs the same unit
// suite with --experimental-test-coverage, parses the "all files" summary and
// exits non-zero when line / branch / function coverage drops below the
// documented floors. The floors live in THRESHOLDS below and are documented in
// docs/testing-ci.md (section 4); override them per-run with
// `--lines <n> --branches <n> --functions <n>` when a deliberate change needs a
// temporary lower bar.
//
// Issue #469 hardens the gate against the Node 22 pin-healing fragility that
// blocked #458 (checkpoints 125-130): Node 22's test runner executes a
// top-level after() hook BEFORE the file's registered tests when the file
// mixes top-level `await import()` with hook registration, so the teardown in
// pin-validation.test.mjs (setDefaultCatalogLoader(null)) emptied the catalog
// before the persistence tests ran and pin healing became a no-op. The
// coverage gate inherited that fragility — the suite failure surfaced as an
// opaque "the test suite itself failed" and the gate went red for a reason
// unrelated to coverage. Mitigations (the #469 hardening does NOT relax the
// floors):
//   1. a pin-healing preflight probe runs the persistence tests alone before
//      the coverage run, so this failure class is caught early with an
//      accurate diagnosis instead of a confusing suite-level one;
//   2. any suite failure whose failing lines match the pin-healing signature
//      prints the #458/#469 diagnosis;
//   3. summary parsing, plausibility and floor evaluation are exported as
//      pure functions (tests import them without launching the suite) and
//      range-validated, so a malformed summary, a NaN reading or an override
//      outside 0-100 can never silently pass the gate.
//
// Usage: node scripts/check-coverage.mjs [--lines 91] [--branches 85] [--functions 84]

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { appendFileSync } from "node:fs";

/** Documented coverage floors (percent). Measured 95.32 / 90.43 / 92.42 on
 *  Node 22 and 90.67 / 86.93 / 85.28 on Node 26 (2026-12, #403); the floors
 *  keep a ~2-5 point margin against the lower of the two so a different
 *  Node minor in CI cannot flap the gate.
 *
 *  Issue #429 re-measured the newest runtime in 3 CI runs
 *  (90.52 / 86.14 / 85.71, zero variance) plus 3 local runs; every metric
 *  stayed above the floors, so that leg became a blocking gate — see
 *  docs/testing-ci.md section 4 (policy marker guard).
 *
 *  Issue #590 re-measured after the round-18 tests (d5-d7) landed:
 *  92.26 / 86.78 / 86.86 on Node 26 (2026-12). Lines and functions were
 *  raised to keep the ~2-point cushion against the lower reading; branches
 *  stays at 84 because the round-18 tests did not raise branch coverage
 *  (86.78 - 85 = 1.78 pts of margin would be below the cushion and could
 *  flap the blocking Node 26 gate).
 *
 *  Issue #619 re-measured after the round-19 tests landed: 92.28 / 86.98 /
 *  86.74 on Node 26 (2026-12). The branch margin over the floor of 84 was
 *  +2.98 pts, clearing the issue's >=2-point-margin rule, so branches was
 *  raised 84 -> 85; the post-raise margin (86.98 - 85 = 1.98 pts) still
 *  passes the blocking Node 26 gate.
 *
 *  Issue #860 re-measured on origin/main (b9eef76, rounds 20-33 tests
 *  landed): 93.28 / 87.84-87.86 / 85.32 on Node 26 (2026-12, two local
 *  runs, ~zero variance). lines was raised 90 -> 91 (post-raise margin
 *  +2.28 pts); branches stays 85 (87.84 - 2 = 85.84 truncates to 85,
 *  margin +2.84) and functions stays 84 because the measured functions
 *  coverage regressed since #619 (86.74 -> 85.32, margin +1.32 pts is
 *  below the 2pt cushion — the #633 low-margin warning already flags it).
 *
 *  Ratchet rule (#860): a static floor freezes growth, so every deliberate
 *  re-measurement (release or round) must raise each floor to
 *  floor(measured - 2 pts) per metric and must NEVER lower one; a metric
 *  whose measured coverage cannot hold the 2pt cushion keeps its current
 *  floor and stays visible via the #633 low-margin warning until tests
 *  restore the margin. Same process as #590/#619: update THRESHOLDS, this
 *  header, docs/testing-ci.md section 4 (EN+ES) and
 *  model-router/test/coverage-policy.test.mjs together. */
export const THRESHOLDS = { lines: 91, branches: 85, functions: 84 };

/** #469: the test file whose persistence tests reproduce the #458/#469
 *  anomaly; the preflight probe runs it alone before the coverage run. */
export const PIN_HEALING_PROBE = "model-router/test/pin-validation.test.mjs";

function parseArgs(argv) {
  const floors = { ...THRESHOLDS };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const name = { "--lines": "lines", "--branches": "branches", "--functions": "functions" }[key];
    if (!name) continue;
    const value = Number(argv[i + 1]);
    if (!Number.isFinite(value)) {
      console.error(`check-coverage: ${key} requires a numeric value`);
      process.exit(2);
    }
    // #469: an override outside 0-100 would silently neuter the gate
    // (--lines 150 or --lines -5 both let everything through), so reject it
    // instead of letting a typo disable the policy.
    if (value < 0 || value > 100) {
      console.error(`check-coverage: ${key} must be between 0 and 100 (got ${value})`);
      process.exit(2);
    }
    floors[name] = value;
    i += 1;
  }
  return floors;
}

/**
 * Extracts the "all files" summary metrics from the coverage output. The
 * summary line looks like:
 *   all files                     |  95.32 |    90.43 |   92.42 |
 * Prefixed with "#" (TAP, Node 20/22) or "ℹ" (spec-style, newer Node).
 * Exported for tests (#469); returns null when the line is absent.
 */
export function parseCoverageSummary(output) {
  const match = /all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/.exec(output);
  if (!match) return null;
  return { lines: Number(match[1]), branches: Number(match[2]), functions: Number(match[3]) };
}

/**
 * #469: true when every measured metric is a finite 0-100 percentage. A NaN
 * or out-of-range reading (a changed summary format, a corrupted run) must
 * never pass the gate silently — `NaN < floor` is false, so an unchecked
 * comparison would report success.
 */
export function isPlausibleMeasurement(measured) {
  return ["lines", "branches", "functions"].every((metric) => {
    const value = measured?.[metric];
    return Number.isFinite(value) && value >= 0 && value <= 100;
  });
}

/** Metrics below their floor, as human-readable violation strings. */
export function evaluateCoverageFloors(measured, floors) {
  const violations = [];
  for (const metric of ["lines", "branches", "functions"]) {
    if (measured[metric] < floors[metric]) {
      violations.push(`${metric} ${measured[metric]}% < floor ${floors[metric]}%`);
    }
  }
  return violations;
}

/**
 * #469: diagnosis for the failure class that blocked #458 — pin-healing tests
 * failing because the catalog loader was emptied before they ran (Node 22 runs
 * a top-level after() hook before the file's tests when the file mixes
 * top-level `await import()` with hook registration). Returns null when the
 * failing lines do not match the pin-healing signature.
 */
export function pinHealingFailureHint(nodeVersion, output) {
  const failedLines = String(output ?? "").split(/\r?\n/).filter((line) => /^not ok|✖|fail/i.test(line));
  if (!failedLines.some((line) => /pin|heal/i.test(line))) return null;
  const major = Number(/^v?(\d+)/.exec(String(nodeVersion ?? ""))?.[1]);
  const anomaly = Number.isFinite(major) && major <= 22
    ? [
        `On Node ${major} the test runner can execute a top-level after() hook`,
        "before the file's registered tests when the file mixes top-level",
        "`await import()` with hook registration: the teardown ran",
        "setDefaultCatalogLoader(null) before the persistence tests, emptied",
        "the catalog and turned pin healing into a no-op (#458, #469).",
      ].join(" ")
    : "The catalog loader may have been emptied before the pin tests ran (the #458/#469 failure class).";
  return [
    "check-coverage: the failing tests match the pin-healing class (#458/#469).",
    anomaly,
    "Fix the test isolation instead of relaxing the floors: wrap the",
    "persistence tests in describe() with a beforeEach that re-arms",
    "setDefaultCatalogLoader and keep after() inside the describe (the #458",
    `fix, ${PIN_HEALING_PROBE}).`,
  ].join(" ");
}

/**
 * #633: the measured margin (measured - floor, in points) per metric.
 * Pure function so tests can check the arithmetic without launching the
 * suite; `main` prints it in the gate log and feeds it to the Step Summary.
 */
export function computeMargins(measured, floors) {
  const margins = {};
  for (const metric of ["lines", "branches", "functions"]) {
    margins[metric] = measured[metric] - floors[metric];
  }
  return margins;
}

/**
 * #633: metrics whose margin is below the 2pt cushion, as human-readable
 * warning strings (round-20 decision rule: a blocking coverage gate needs a
 * >=2pt margin so a different Node minor cannot flap it red). Non-blocking:
 * the gate only fails on floor violations, but a sub-2pt margin is surfaced
 * as a warning so the flaky-gate noise of #633 (~+1.98pt branches on Node 26)
 * is visible before it becomes a red build.
 */
export const LOW_MARGIN_PT = 2;
export function lowMarginWarnings(margins) {
  const warnings = [];
  for (const metric of ["lines", "branches", "functions"]) {
    const margin = margins?.[metric];
    if (Number.isFinite(margin) && margin < LOW_MARGIN_PT) {
      warnings.push(
        `${metric} margin +${margin.toFixed(2)}pt < ${LOW_MARGIN_PT}pt cushion ` +
        "(round-20 rule: a thin margin on one Node minor can flap the gate red)",
      );
    }
  }
  return warnings;
}

/** #469: runs the pin-healing probe alone on this runtime (no coverage
 *  instrumentation), so a test-runner anomaly is attributed accurately. */
function runPinHealingPreflight(cwd) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ["--test", PIN_HEALING_PROBE], {
      cwd, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.on("close", (code) => done({ code: code ?? 1, output }));
  });
}

/** #469: direct-execution guard so tests can import the pure functions above
 *  without launching the coverage run (same pattern as check-coverage-node.mjs). */
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  if (resolve(entry) === self) return true;
  return process.platform === "win32" && resolve(entry).toLowerCase() === self.toLowerCase();
}

async function main() {
  const floors = parseArgs(process.argv.slice(2));
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), "..");

  // #469 preflight: verify pin healing works on this runtime before spending
  // minutes on the coverage run. A failure here is the #458 class: attribute
  // it accurately instead of letting it surface as an opaque suite failure.
  const probe = await runPinHealingPreflight(cwd);
  if (probe.code !== 0) {
    console.error(`check-coverage: PIN-HEALING PREFLIGHT FAILED on Node ${process.version} (exit ${probe.code}).`);
    console.error(probe.output.split(/\r?\n/).filter((line) => /^not ok|✖|fail/i.test(line)).slice(0, 20).join("\n"));
    const hint = pinHealingFailureHint(process.version, probe.output);
    if (hint) console.error(hint);
    else console.error(`check-coverage: fix ${PIN_HEALING_PROBE} before measuring coverage; the floors are not the problem.`);
    process.exit(probe.code || 1);
  }
  console.log(`check-coverage: pin-healing preflight passed on Node ${process.version} (${PIN_HEALING_PROBE}).`);

  const child = spawn(
    process.execPath,
    // Node >= 21 expands this glob itself; passing the bare directory instead
    // makes Node 22 treat it as an entry module (MODULE_NOT_FOUND) when
    // combined with --experimental-test-coverage.
    ["--test", "--experimental-test-coverage", "model-router/test/**/*.test.mjs"],
    // #481 parity: the fs-injection/fsync seams in atomic-write.mjs are
    // double-gated on NODE_ENV === "test" (scripts/run-tests.mjs:9). Without
    // this the 9 seam tests fail and the gate reports an opaque suite failure.
    { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_ENV: "test" } },
  );

  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  child.on("close", (code) => {
    if (code !== 0) {
      console.error(`check-coverage: the test suite itself failed (exit ${code}); fixing tests comes before coverage.`);
      console.error(output.split(/\r?\n/).filter((line) => /^not ok|✖|fail/i.test(line)).slice(0, 20).join("\n"));
      // #469: if the failing lines match the pin-healing signature anyway,
      // add the #458/#469 diagnosis instead of leaving it opaque.
      const hint = pinHealingFailureHint(process.version, output);
      if (hint) console.error(hint);
      process.exit(code || 1);
    }
    const measured = parseCoverageSummary(output);
    if (!measured) {
      console.error("check-coverage: could not parse the coverage summary (\"all files\" line not found).");
      console.error("If this Node version changed the --experimental-test-coverage output, update the regex here.");
      process.exit(1);
    }
    // #469: refuse to pass the gate on an implausible reading (NaN or
    // out-of-range) — a format change must fail loudly, not silently pass.
    if (!isPlausibleMeasurement(measured)) {
      console.error(`check-coverage: implausible coverage summary (${JSON.stringify(measured)});`);
      console.error("every metric must be a finite percentage between 0 and 100. Refusing to pass the gate on an unparsable reading.");
      process.exit(1);
    }
    const violations = evaluateCoverageFloors(measured, floors);
    console.log(`check-coverage: lines ${measured.lines}% / branches ${measured.branches}% / functions ${measured.functions}%`);
    console.log(`check-coverage: floors ${floors.lines}% / ${floors.branches}% / ${floors.functions}% (docs/testing-ci.md section 4)`);
    // #414: print the margin over the floors per metric so drift on a different
    // Node major (e.g. the informational Node 26 leg) is visible in the log.
    // #633: the same margins are computed by computeMargins (pure, tested) and
    // also written to the GitHub Step Summary so the margin is visible without
    // digging through logs.
    const margins = computeMargins(measured, floors);
    const marginPts = (metric) => `${margins[metric] >= 0 ? "+" : ""}${margins[metric].toFixed(2)}`;
    console.log(
      `check-coverage: margins (measured - floor, pts) lines ${marginPts("lines")} / branches ${marginPts("branches")} / functions ${marginPts("functions")}`,
    );
    // #633: warn (never block) when any margin is under the 2pt cushion.
    const lowWarnings = lowMarginWarnings(margins);
    for (const warning of lowWarnings) console.log(`check-coverage: WARNING: ${warning}`);
    // #633: Step Summary input — append the margins and any low-margin warning
    // to $GITHUB_STEP_SUMMARY when running inside GitHub Actions.
    if (process.env.GITHUB_STEP_SUMMARY) {
      const summaryLines = [
        "### Coverage gate margins (#633)",
        "",
        `| metric | measured | floor | margin (pts) |`,
        `| --- | --- | --- | --- |`,
        `| lines | ${measured.lines}% | ${floors.lines}% | ${marginPts("lines")} |`,
        `| branches | ${measured.branches}% | ${floors.branches}% | ${marginPts("branches")} |`,
        `| functions | ${measured.functions}% | ${floors.functions}% | ${marginPts("functions")} |`,
        "",
      ];
      if (lowWarnings.length > 0) {
        summaryLines.push(`> **⚠ Low margin (< ${LOW_MARGIN_PT}pt):** ${lowWarnings.join("; ")}.`, "");
      }
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryLines.join("\n") + "\n");
    }
    if (violations.length > 0) {
      console.error(`check-coverage: COVERAGE REGRESSION: ${violations.join("; ")}.`);
      console.error("Add tests for the uncovered paths, or document the new floor and update THRESHOLDS + docs/testing-ci.md.");
      process.exit(1);
    }
    console.log("check-coverage: all metrics at or above the documented floors.");
  });
}

if (isDirectRun()) {
  main();
}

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
// Usage: node scripts/check-coverage.mjs [--lines 88] [--branches 84] [--functions 82]

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/** Documented coverage floors (percent). Measured 95.32 / 90.43 / 92.42 on
 *  Node 22 and 90.67 / 86.93 / 85.28 on Node 26 (2026-12, #403); the floors
 *  keep a ~2-5 point margin against the lower of the two so a different
 *  Node minor in CI cannot flap the gate.
 *
 *  Issue #429 re-measured the newest runtime in 3 CI runs
 *  (90.52 / 86.14 / 85.71, zero variance) plus 3 local runs; every metric
 *  stayed above the floors, so that leg became a blocking gate — see
 *  docs/testing-ci.md section 4 (policy marker guard). */
const THRESHOLDS = { lines: 88, branches: 84, functions: 82 };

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
    floors[name] = value;
    i += 1;
  }
  return floors;
}

const floors = parseArgs(process.argv.slice(2));

const child = spawn(
  process.execPath,
  // Node >= 21 expands this glob itself; passing the bare directory instead
  // makes Node 22 treat it as an entry module (MODULE_NOT_FOUND) when
  // combined with --experimental-test-coverage.
  ["--test", "--experimental-test-coverage", "model-router/test/**/*.test.mjs"],
  { cwd: resolve(dirname(fileURLToPath(import.meta.url)), ".."), stdio: ["ignore", "pipe", "pipe"] },
);

let output = "";
child.stdout.on("data", (chunk) => { output += chunk; });
child.stderr.on("data", (chunk) => { output += chunk; });

child.on("close", (code) => {
  if (code !== 0) {
    console.error(`check-coverage: the test suite itself failed (exit ${code}); fixing tests comes before coverage.`);
    console.error(output.split(/\r?\n/).filter((line) => /^not ok|✖|fail/i.test(line)).slice(0, 20).join("\n"));
    process.exit(code || 1);
  }
  // The summary line looks like:
  //   all files                     |  95.32 |    90.43 |   92.42 |
  // Prefixed with "#" (TAP, Node 20/22) or "ℹ" (spec-style, newer Node).
  const match = output.match(/all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/);
  if (!match) {
    console.error("check-coverage: could not parse the coverage summary (\"all files\" line not found).");
    console.error("If this Node version changed the --experimental-test-coverage output, update the regex here.");
    process.exit(1);
  }
  const measured = { lines: Number(match[1]), branches: Number(match[2]), functions: Number(match[3]) };
  const violations = [];
  for (const metric of ["lines", "branches", "functions"]) {
    if (measured[metric] < floors[metric]) {
      violations.push(`${metric} ${measured[metric]}% < floor ${floors[metric]}%`);
    }
  }
  console.log(`check-coverage: lines ${measured.lines}% / branches ${measured.branches}% / functions ${measured.functions}%`);
  console.log(`check-coverage: floors ${floors.lines}% / ${floors.branches}% / ${floors.functions}% (docs/testing-ci.md section 4)`);
  // #414: print the margin over the floors per metric so drift on a different
  // Node major (e.g. the informational Node 26 leg) is visible in the log.
  const marginPts = (metric) => {
    const delta = measured[metric] - floors[metric];
    return `${delta >= 0 ? "+" : ""}${delta.toFixed(2)}`;
  };
  console.log(
    `check-coverage: margins (measured - floor, pts) lines ${marginPts("lines")} / branches ${marginPts("branches")} / functions ${marginPts("functions")}`,
  );
  if (violations.length > 0) {
    console.error(`check-coverage: COVERAGE REGRESSION: ${violations.join("; ")}.`);
    console.error("Add tests for the uncovered paths, or document the new floor and update THRESHOLDS + docs/testing-ci.md.");
    process.exit(1);
  }
  console.log("check-coverage: all metrics at or above the documented floors.");
});

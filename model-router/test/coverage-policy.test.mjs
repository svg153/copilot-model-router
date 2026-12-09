// Guard #429: the Node 26 coverage policy is data-driven and must stay in
// sync across three artifacts:
//   1. the documented floors in docs/testing-ci.md (section 4),
//   2. THRESHOLDS in scripts/check-coverage.mjs,
//   3. the coverage job in .github/workflows/test.yml, including whether the
//      policy marker documents it as blocking or informational.
// The 3-run Node 26 measurement data behind the decision lives in section 4;
// this test checks the artifacts never drift apart (floors mismatch, a job
// silently re-added with continue-on-error, a matrix/engine change sneaking
// in "alongside" the promotion, or the decision data being removed).
//
// #469 extends this guard to the gate's own logic: the Node 22 pin-healing
// fragility that blocked #458 (a top-level after() hook running before the
// file's tests and emptying the catalog loader) must stay covered — the
// reproduced case is exercised behaviorally below, and the parsing / floor /
// diagnostic helpers of scripts/check-coverage.mjs are unit-tested so a
// malformed summary or an unrelated failure can never pass or be
// misattributed.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    THRESHOLDS,
    parseCoverageSummary,
    isPlausibleMeasurement,
    evaluateCoverageFloors,
    pinHealingFailureHint,
    PIN_HEALING_PROBE,
    computeMargins,
    lowMarginWarnings,
    LOW_MARGIN_PT,
} from "../../scripts/check-coverage.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const read = (rel) => readFile(join(repoRoot, rel), "utf8");

/** Extract the `coverage-node-gate` job block from test.yml (up to the next
 *  top-level job key or end of file). */
function extractJob(workflow, jobName) {
    const match = new RegExp(`^  ${jobName}:\\r?\\n((?:(?!^  \\S)[\\s\\S])*)`, "m").exec(workflow);
    return match ? match[1] : null;
}

test("documented floors match THRESHOLDS in scripts/check-coverage.mjs", async () => {
    const script = await read("scripts/check-coverage.mjs");
    const scriptFloors = /const THRESHOLDS = \{ lines: (\d+), branches: (\d+), functions: (\d+) \}/.exec(script);
    assert.ok(scriptFloors, "THRESHOLDS literal not found in scripts/check-coverage.mjs");

    const doc = await read("docs/testing-ci.md");
    const docFloors = /The floors are \*\*lines (\d+)%, branches (\d+)%, functions (\d+)%\*\*/.exec(doc);
    assert.ok(docFloors, "floors sentence not found in docs/testing-ci.md section 4");
    const groups = docFloors.slice(1).map(Number);
    assert.deepEqual(
        [Number(scriptFloors[1]), Number(scriptFloors[2]), Number(scriptFloors[3])],
        groups,
        "docs/testing-ci.md floors drifted from THRESHOLDS in scripts/check-coverage.mjs",
    );
});

test("Node 26 policy marker in docs matches the coverage job in test.yml", async () => {
    const doc = await read("docs/testing-ci.md");
    const markerLine = doc.split(/\r?\n/).find((line) => line.includes("Policy marker (#429)"));
    assert.ok(markerLine, "policy marker line (#429) missing from docs/testing-ci.md");
    let documented;
    if (/\*\*blocking\*\*/.test(markerLine)) documented = "blocking";
    else if (/\*\*informational\*\*/.test(markerLine)) documented = "informational";
    else assert.fail("policy marker must state **blocking** or **informational**");
    assert.match(markerLine, /coverage-node-gate/, "policy marker must name the coverage-node-gate job");

    const workflow = await read(".github/workflows/test.yml");
    const block = extractJob(workflow, "coverage-node-gate");
    assert.ok(block, "coverage-node-gate job missing from .github/workflows/test.yml");
    assert.match(block, /node-version: "26"/, "coverage job must run on Node 26");
    assert.match(block, /scripts\/check-coverage\.mjs/, "coverage job must run scripts/check-coverage.mjs");
    const actual = /\n\s+continue-on-error:\s*true/.test(block) ? "informational" : "blocking";
    assert.equal(actual, documented,
        `workflow/job state (${actual}) drifted from the documented policy marker (${documented})`);
});

test("the #429 decision keeps its 3-run measurement data (#429)", async () => {
    const doc = await read("docs/testing-ci.md");
    const runIds = new Set(doc.match(/actions\/runs\/(\d+)/g) ?? []);
    assert.ok(runIds.size >= 3,
        `section 4 must link at least 3 measurement runs, found ${runIds.size}`);
    // The measured Node 26 numbers from the 3 CI runs must stay documented.
    assert.match(doc, /90\.52/, "Node 26 CI measurement (lines 90.52) missing from docs");
    assert.match(doc, /86\.14/, "Node 26 CI measurement (branches 86.14) missing from docs");
    assert.match(doc, /85\.71/, "Node 26 CI measurement (functions 85.71) missing from docs");
});

test("#429 did not change the matrix or engines (#429)", async () => {
    const workflow = await read(".github/workflows/test.yml");
    assert.match(workflow, /node: \["22", "24"\]/,
        "the general matrix must stay [\"22\", \"24\"] (#429 forbids changing it)");
    const pkg = JSON.parse(await read("package.json"));
    assert.equal(pkg.engines.node, ">=22", "engines must stay >=22 (#429 forbids changing it)");
});

// ---- #469: the gate logic itself -----------------------------------------

test("the #469 mitigation keeps the documented floors and parses both summary formats", () => {
    assert.deepEqual(THRESHOLDS, { lines: 91, branches: 85, functions: 84 },
        "the documented floors must stay in sync with scripts/check-coverage.mjs (#860 ratchet re-measurement)");
    // TAP style ("#" prefix, Node 20/22) and spec style ("ℹ" prefix, newer).
    const tap = "# all files                     |  95.32 |    90.43 |   92.42 |";
    const spec = "ℹ all files                     |  90.52 |    86.14 |   85.71 |";
    assert.deepEqual(parseCoverageSummary(tap), { lines: 95.32, branches: 90.43, functions: 92.42 });
    assert.deepEqual(parseCoverageSummary(spec), { lines: 90.52, branches: 86.14, functions: 85.71 });
    assert.equal(parseCoverageSummary("no summary line here"), null,
        "a missing summary must be reported, never guessed");
});

test("evaluateCoverageFloors blocks a regression and passes an at-floor reading", () => {
    // #860: derive the scenario from THRESHOLDS so a ratchet raise cannot
    // silently break (or silently neuter) this guard.
    const atFloors = { lines: THRESHOLDS.lines, branches: THRESHOLDS.branches, functions: THRESHOLDS.functions };
    assert.deepEqual(evaluateCoverageFloors(atFloors, THRESHOLDS), []);
    const violations = evaluateCoverageFloors(
        { lines: THRESHOLDS.lines - 0.01, branches: THRESHOLDS.branches, functions: THRESHOLDS.functions },
        THRESHOLDS,
    );
    assert.equal(violations.length, 1);
    assert.match(violations[0], new RegExp(`lines ${(THRESHOLDS.lines - 0.01).toFixed(2)}% < floor ${THRESHOLDS.lines}%`));
    // #469: a NaN or out-of-range reading must not pass silently
    // (NaN < floor is false, so an unchecked comparison reports success).
    assert.ok(isPlausibleMeasurement({ lines: 90, branches: 86, functions: 85 }));
    assert.ok(!isPlausibleMeasurement({ lines: NaN, branches: 86, functions: 85 }),
        "NaN must never be plausible");
    assert.ok(!isPlausibleMeasurement({ lines: 101, branches: 86, functions: 85 }),
        "a percentage above 100 is an implausible reading");
    assert.ok(!isPlausibleMeasurement(null));
});

// ---- #633: margin surfacing and the <2pt low-margin warning --------------

test("#633 computeMargins reports measured-minus-floor per metric, signs included", () => {
    // #860: pin the scenario to the #619-era floors (90/85/84) so the
    // arithmetic stays stable when the #860 ratchet raises THRESHOLDS.
    const floors = { lines: 90, branches: 85, functions: 84 };
    const margins = computeMargins({ lines: 92.28, branches: 86.98, functions: 86.74 }, floors);
    // Float subtraction noise (~1e-14): compare the printed 2-decimal values.
    assert.equal(margins.lines.toFixed(2), "2.28");
    assert.equal(margins.branches.toFixed(2), "1.98"); // the #619 post-raise margin that motivated #633
    assert.equal(margins.functions.toFixed(2), "2.74");
    // Negative margins (a violation reading) must stay negative, not clamp to 0.
    const neg = computeMargins({ lines: 89.5, branches: 85, functions: 84 }, floors);
    assert.equal(neg.lines, -0.5);
    assert.equal(neg.branches, 0);
    // The live THRESHOLDS are used as-is (no clamping, no offsets).
    const live = computeMargins(
        { lines: THRESHOLDS.lines + 1, branches: THRESHOLDS.branches + 1, functions: THRESHOLDS.functions + 1 },
        THRESHOLDS,
    );
    assert.equal(live.lines.toFixed(2), "1.00");
    assert.equal(live.branches.toFixed(2), "1.00");
    assert.equal(live.functions.toFixed(2), "1.00");
});

test("#633 lowMarginWarnings flags every metric under the 2pt cushion and only those", () => {
    assert.equal(LOW_MARGIN_PT, 2, "the round-20 cushion rule is 2pt");
    // The #619 post-raise Node 26 readings against the #619-era floors
    // (#860: pinned locally so a ratchet raise cannot shift the scenario):
    // branches 86.98 - 85 = +1.98pt is under the cushion; lines/functions
    // clear it.
    const floors = { lines: 90, branches: 85, functions: 84 };
    const margins = computeMargins({ lines: 92.28, branches: 86.98, functions: 86.74 }, floors);
    const warnings = lowMarginWarnings(margins);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /branches/);
    assert.match(warnings[0], /1\.98/);
    assert.match(warnings[0], /2/);
    assert.match(warnings[0], /round-20/);
    // Exactly 2pt is NOT a warning (the rule is "under 2pt").
    const exact = lowMarginWarnings(computeMargins({ lines: 92, branches: 87, functions: 86 }, floors));
    assert.equal(exact.length, 0);
    // A healthy reading produces no warnings; a non-finite margin never does.
    assert.deepEqual(lowMarginWarnings({ lines: 5, branches: 5, functions: 5 }), []);
    assert.deepEqual(lowMarginWarnings({ lines: NaN, branches: 5, functions: 5 }), []);
});

test("pinHealingFailureHint names the #458/#469 class only for pin-test failures", () => {
    const failing = [
        "# Subtest: pin healing via saveRouting",
        "not ok 5 - loadRouting keeps an unconfirmable pin, warns once, and dedupes",
        "not ok 7 - saveRouting accepts a valid pin and heals the bare id on write",
    ].join("\n");
    const hint = pinHealingFailureHint("v22.22.2", failing);
    assert.ok(hint, "a pin-healing failure must produce the #458/#469 diagnosis");
    assert.match(hint, /#458/);
    assert.match(hint, /#469/);
    assert.match(hint, /after\(\)/, "the hint must explain the hook-ordering anomaly");
    assert.match(hint, /setDefaultCatalogLoader/);
    assert.match(hint, /beforeEach/, "the hint must point at the #458 isolation fix");
    // Unrelated failures get no hint — the diagnosis must stay specific.
    assert.equal(pinHealingFailureHint("v22.22.2", "not ok 12 - server SSE broadcast"), null);
    assert.equal(pinHealingFailureHint("v26.10.0", ""), null);
});

test("the reproduced #469 case: a disarmed catalog turns pin healing into a no-op (#458 anomaly)", async () => {
    // The #458 anomaly, reproduced deterministically without depending on the
    // Node version's hook ordering: whatever empties the catalog loader before
    // the persistence tests runs (an early after() hook on Node 22, or any
    // other disarming path), healing and validation must degrade to no-ops —
    // that is the fragility the coverage gate inherited — and the #458 fix
    // pattern (re-arming the loader per test) must restore healing.
    // COPILOT_HOME is captured at module load, so the sandbox home must be set
    // BEFORE the dynamic import of anything under test.
    const home = await mkdtemp(join(tmpdir(), "model-router-469-"));
    process.env.COPILOT_HOME = home;
    const artifacts = join(home, "extensions", "model-router", "artifacts");
    await mkdir(artifacts, { recursive: true });
    const { setDefaultCatalogLoader, saveRouting, ROUTING_FILE } = await import("../routing.mjs");
    const CATALOG = [{ models: [{ id: "nanbuilders/qwen3.8-flash" }] }];
    try {
        await writeFile(ROUTING_FILE, `${JSON.stringify({ version: 1, roles: {} })}\n`);
        // Anomaly state: setDefaultCatalogLoader(null) ran before the tests.
        setDefaultCatalogLoader(null);
        const unhealed = await saveRouting({ roles: { execute: { model: "qwen3.8-flash" } } });
        assert.equal(unhealed.roles.execute.model, "qwen3.8-flash",
            "with an empty catalog the bare id stays bare — the reproduced fragility");
        // Mitigation pattern (#458): beforeEach re-arms the loader per test.
        setDefaultCatalogLoader(async () => CATALOG);
        const healed = await saveRouting({ roles: { execute: { model: "qwen3.8-flash" } } });
        assert.equal(healed.roles.execute.model, "nanbuilders/qwen3.8-flash",
            "re-arming the loader (describe + beforeEach) restores healing");
    } finally {
        setDefaultCatalogLoader(null);
        await removeTempDir(home);
    }
});

test("the preflight probe points at the file whose tests reproduce the anomaly (#469)", async () => {
    assert.equal(PIN_HEALING_PROBE, "model-router/test/pin-validation.test.mjs");
    const probe = await read(PIN_HEALING_PROBE);
    // The #458 isolation pattern must stay in the probed file: persistence
    // tests wrapped in describe() with a beforeEach that re-arms the loader.
    assert.match(probe, /describe\("pin healing via saveRouting"/,
        "the probe file must keep the #458 describe isolation");
    assert.match(probe, /beforeEach\(\(\) => setDefaultCatalogLoader/,
        "the probe file must re-arm the catalog loader before each test (#458)");
});

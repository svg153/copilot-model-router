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

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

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

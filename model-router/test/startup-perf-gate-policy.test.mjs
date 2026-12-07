// Guard #544: the server startup performance gate must stay in sync across
// four artifacts:
//   1. the `profile:startup:gate` script in package.json,
//   2. the `startup-perf-gate` job in .github/workflows/test.yml (blocking),
//   3. GATE_BUDGET_MS in scripts/profile-server-startup.mjs,
//   4. the documented threshold + policy marker in docs/testing-ci.md section 10.
// Plus the acceptance proof: an artificial regression (a budget smaller than
// any real boot) makes the gate exit non-zero, while the real budget passes.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFile(join(repoRoot, rel), "utf8");
const PROFILE_SCRIPT = join(repoRoot, "scripts", "profile-server-startup.mjs");

/** Extract a top-level job block from test.yml (up to the next job key or EOF). */
function extractJob(workflow, jobName) {
    const match = new RegExp(`^  ${jobName}:\\r?\\n((?:(?!^  \\S)[\\s\\S])*)`, "m").exec(workflow);
    return match ? match[1] : null;
}

function runGate(extraArgs) {
    return spawnSync(process.execPath, [PROFILE_SCRIPT, "--gate", ...extraArgs], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 120_000,
    });
}

test("package.json declares the startup gate script", async () => {
    const pkg = JSON.parse(await read("package.json"));
    assert.equal(
        pkg.scripts["profile:startup:gate"],
        "node scripts/profile-server-startup.mjs --gate",
        "package.json profile:startup:gate script drifted"
    );
});

test("test.yml startup-perf-gate job runs the blocking gate", async () => {
    const workflow = await read(".github/workflows/test.yml");
    const job = extractJob(workflow, "startup-perf-gate");
    assert.ok(job, "startup-perf-gate job not found in .github/workflows/test.yml");
    assert.match(job, /npm run profile:startup:gate/, "job does not run the gate npm script (#544)");
    assert.doesNotMatch(job, /(^\s*continue-on-error\s*:)/m, "startup perf gate must be blocking: no continue-on-error key");
    assert.doesNotMatch(job, /profile-server-startup\.mjs[^\n]*\|\|/, "gate step must not swallow the exit code with `||`");
});

test("GATE_BUDGET_MS in the script matches the documented 2000 ms threshold", async () => {
    const script = await read("scripts/profile-server-startup.mjs");
    const budget = /const GATE_BUDGET_MS = (\d+);/.exec(script);
    assert.ok(budget, "GATE_BUDGET_MS literal not found in scripts/profile-server-startup.mjs");

    const doc = await read("docs/testing-ci.md");
    assert.match(doc, /## 10\. Server startup performance gate/, "section 10 missing from docs/testing-ci.md");
    assert.ok(
        doc.includes(`**Threshold: ${budget[1]} ms**`),
        `documented threshold drifted from GATE_BUDGET_MS (${budget[1]} ms)`
    );
    assert.match(
        doc,
        /Policy marker \(#544\)[\s\S]*blocking[\s\S]*threshold is \*\*\d+ ms\*\*/,
        "policy marker must document the gate as blocking with an ms threshold"
    );
});

test("an artificial regression (>budget) fails the gate; the real budget passes (#544 acceptance)", async () => {
    // Artificial regression: no real boot can fit in 1 ms, so the gate must
    // exit non-zero with a FAIL verdict — the same class of failure a heavy
    // module added to the boot graph would produce in CI.
    const regressed = runGate(["--budget-ms", "1", "--runs", "1"]);
    assert.equal(regressed.status, 1, `expected exit 1 on artificial regression, got ${regressed.status}\n${regressed.stdout}`);
    assert.match(regressed.stdout, /FAIL/, "gate output must report a FAIL verdict");
    assert.match(regressed.stderr, /startup perf gate/, "failure must be explained on stderr");

    // Healthy budget: the real gate run (1 boot) must pass.
    const healthy = runGate(["--runs", "1"]);
    assert.equal(healthy.status, 0, `expected exit 0 with the real budget, got ${healthy.status}\n${healthy.stdout}${healthy.stderr}`);
    assert.match(healthy.stdout, /PASS/, "gate output must report a PASS verdict");
});

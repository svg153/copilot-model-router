// Guard #840/#857: the server cold-start bench must stay in sync across three
// artifacts:
//   1. the `bench:startup` script in package.json,
//   2. the `startup-bench` job in .github/workflows/test.yml (BLOCKING since
//      issue #857: the job-level continue-on-error was removed after the
//      calibration samples; it must never come back silently),
//   3. the STARTUP_BUDGET_MS env-tunable soft budget in
//      scripts/startup-bench.mjs.
// Plus the acceptance proof: an artificial regression (a budget smaller than
// any real cold start) makes the bench exit non-zero with a FAIL verdict, while
// the real budget passes.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFile(join(repoRoot, rel), "utf8");
const BENCH_SCRIPT = join(repoRoot, "scripts", "startup-bench.mjs");

function runBench(env) {
    return spawnSync(process.execPath, [BENCH_SCRIPT, "--runs", "1"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 120_000,
        env: { ...process.env, ...env },
    });
}

test("package.json declares the cold-start bench script", async () => {
    const pkg = JSON.parse(await read("package.json"));
    assert.equal(
        pkg.scripts["bench:startup"],
        "node scripts/startup-bench.mjs",
        "package.json bench:startup script drifted"
    );
});

test("test.yml startup-bench job runs the bench blocking (#840, promoted in #857)", async () => {
    const workflow = await read(".github/workflows/test.yml");
    const match = new RegExp(`^  startup-bench:\\r?\\n((?:(?!^  \\S)[\\s\\S])*)`, "m").exec(workflow);
    assert.ok(match, "startup-bench job not found in .github/workflows/test.yml");
    assert.match(match[1], /npm run bench:startup/, "job does not run the bench npm script (#840)");
    assert.doesNotMatch(
        match[1],
        /^\s*continue-on-error:/m,
        "the job is blocking since #857: continue-on-error must not come back"
    );
});

test("STARTUP_BUDGET_MS is the env-tunable soft budget (#840)", async () => {
    const script = await read("scripts/startup-bench.mjs");
    assert.match(script, /STARTUP_BUDGET_MS/, "the bench must read the STARTUP_BUDGET_MS env var");
    assert.match(script, /DEFAULT_BUDGET_MS = \d+/, "the bench must carry a documented default budget");
});

test("an artificial regression (>budget) fails the bench; the real budget passes (#840 acceptance)", () => {
    // Artificial regression: no real cold start fits in 1 ms, so the bench must
    // exit non-zero with a FAIL verdict — the same class of failure a heavier
    // boot graph would produce in CI.
    const regressed = runBench({ STARTUP_BUDGET_MS: "1" });
    assert.equal(regressed.status, 1, `expected exit 1 on artificial regression, got ${regressed.status}\n${regressed.stdout}`);
    assert.match(regressed.stdout, /FAIL/, "bench output must report a FAIL verdict");
    assert.match(regressed.stderr, /startup bench/, "failure must be explained on stderr");

    // Healthy budget: the real bench run (1 boot) must pass.
    const healthy = runBench({});
    assert.equal(healthy.status, 0, `expected exit 0 with the real budget, got ${healthy.status}\n${healthy.stdout}${healthy.stderr}`);
    assert.match(healthy.stdout, /PASS/, "bench output must report a PASS verdict");
});

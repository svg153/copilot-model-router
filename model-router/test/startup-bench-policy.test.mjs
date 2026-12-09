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
// Issue #880 adds two gated request-path phases measured after the cold-start
// gate: routing-resolution against an ABSOLUTE p95 budget (sub-ms phase, >2x CI
// run-to-run noise) and the save+apply HTTP round-trip against a per-platform
// committed baseline with an asymmetric band (±15% strict degradation,
// improvement floor --band-floor) and retries. The calibration mode, the
// per-platform baseline file, and the artificial breach must all hold.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFile(join(repoRoot, rel), "utf8");
const BENCH_SCRIPT = join(repoRoot, "scripts", "startup-bench.mjs");

function runBench(env, extraArgs = []) {
    return spawnSync(process.execPath, [BENCH_SCRIPT, "--runs", "1", ...extraArgs], {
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

    // Healthy budget: the real bench run (1 boot) must pass. --no-gate keeps
    // this check focused on the #840 cold-start gate; the #880 relative-band
    // gate is covered by its own test below.
    const healthy = runBench({}, ["--no-gate"]);
    assert.equal(healthy.status, 0, `expected exit 0 with the real budget, got ${healthy.status}\n${healthy.stdout}${healthy.stderr}`);
    assert.match(healthy.stdout, /PASS/, "bench output must report a PASS verdict");
});

// --- issue #880: request-path latency budgets ------------------------------------

test("#880: the committed baseline carries per-platform positive http p95 anchors", async () => {
    const baseline = JSON.parse(await read("scripts/startup-bench.baseline.json"));
    assert.ok(baseline.platforms && typeof baseline.platforms === "object",
        "baseline must be a per-platform map (issue #880 follow-up: no cross-platform anchors)");
    for (const platform of ["win32", "linux"]) {
        const entry = baseline.platforms[platform];
        assert.ok(entry, `baseline must carry a "${platform}" entry (CI runs both)`);
        const p95Ms = entry.phases?.httpRoundTrip?.p95Ms;
        assert.equal(typeof p95Ms, "number", `baseline ${platform} phase "httpRoundTrip" must carry a numeric p95Ms`);
        assert.ok(p95Ms > 0, `baseline ${platform} httpRoundTrip p95Ms must be positive, got ${p95Ms}`);
    }
});

test("#880: --calibrate prints a parseable JSON report for both phases", () => {
    const result = runBench({}, ["--calibrate", "--resolve-iters", "5", "--rt-iters", "1"]);
    assert.equal(result.status, 0, `--calibrate must exit 0, got ${result.status}\n${result.stdout}${result.stderr}`);
    // stdout may carry model-router warnings on stderr only; parse the JSON block.
    const report = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
    assert.equal(report.issue, 880);
    for (const phase of ["routingResolution", "httpRoundTrip"]) {
        assert.ok(report[phase].p95Ms > 0, `${phase} must report a positive p95Ms`);
        assert.ok(Array.isArray(report[phase].samples) && report[phase].samples.length > 0);
    }
});

test("#880: the committed baseline gates a healthy run to exit 0", () => {
    // Contract test for the gate plumbing (baseline load, ratio math, ok
    // verdicts), not a perf-regression check: the band is widened so the
    // assertion is deterministic while the suite runs under parallel load.
    // The strict ±15% gate lives in the dedicated startup-bench CI job.
    const result = runBench({ STARTUP_BENCH_REL_THRESHOLD: "2.0" });
    assert.equal(result.status, 0, `gated run must pass against the committed baseline, got ${result.status}\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /routing-resolution/, "gated output must report the routing-resolution phase");
    assert.match(result.stdout, /http-round-trip/, "gated output must report the http round-trip phase");
    assert.match(result.stdout, /\[ok\]/, "healthy gated phases must be marked ok");
});

test("#880: an artificial breach (tight relative band, zero budget) fails the bench", () => {
    // A 0.1% band is tighter than any real run-to-run jitter, and a 0.001ms
    // routing budget is below any real p95, so the bench must exit non-zero
    // with BREACH verdicts — the same class of failure a genuine request-path
    // regression would produce in either gate mode.
    const breached = runBench({
        STARTUP_BENCH_REL_THRESHOLD: "0.001",
        STARTUP_RESOLVE_BUDGET_MS: "0.001",
        STARTUP_BENCH_RETRIES: "0",
        STARTUP_BENCH_RT_ITERS: "1",
    });
    assert.equal(breached.status, 1, `expected exit 1 on artificial breach, got ${breached.status}\n${breached.stdout}`);
    assert.match(breached.stdout, /BREACH/, "bench output must report a BREACH verdict");
    assert.match(breached.stderr, /startup bench/, "breach must be explained on stderr");
});

test("#899: the linux baseline anchor is aligned with the CI job runtime", async () => {
    // Issue #899: the linux anchor must describe the runtime the gated job
    // actually runs on — no cross-runtime anchors (the pre-#899 WSL node 23
    // anchor overestimated the ubuntu/node-22 runner by ~50-120% and would
    // have masked real regressions). If this job's pinned node-version is
    // bumped, the anchor must be recalibrated on the new runtime and this
    // test forces that conversation instead of drifting silently.
    const baseline = JSON.parse(await read("scripts/startup-bench.baseline.json"));
    const workflow = await read(".github/workflows/test.yml");
    const job = new RegExp(`^  startup-bench:\\r?\\n((?:(?!^  \\S)[\\s\\S])*)`, "m").exec(workflow);
    assert.ok(job, "startup-bench job not found in .github/workflows/test.yml");
    const pinned = /node-version:\s*"?(\d+)/.exec(job[1]);
    assert.ok(pinned, "startup-bench job must pin a node-version major");
    const linux = baseline.platforms.linux;
    assert.ok(linux, "baseline must carry a linux entry");
    assert.ok(
        typeof linux.node === "string" && linux.node.startsWith(`v${pinned[1]}.`),
        `linux anchor runtime "${linux.node}" must match the CI job's pinned node major v${pinned[1]} ` +
            "(#899: regenerate the entry on the gated runtime with --update-baseline)"
    );
    assert.match(
        String(linux.note ?? ""),
        /#899/,
        "the linux entry note must document the #899 CI-runtime recalibration and its run data"
    );
    // The recalibrated anchor must keep >=20% margin on both band edges against
    // the observed CI distribution (p95 5.385-9.474ms across the 9 runs cited
    // in the note): degradation line above the observed max, improvement line
    // below the observed min.
    const p95Ms = linux.phases.httpRoundTrip.p95Ms;
    assert.ok(p95Ms * (1 + 0.15) > 9.474, `degradation line ${p95Ms * 1.15}ms must stay above the observed CI max 9.474ms`);
    assert.ok(p95Ms * 0.4 < 5.385, `improvement line ${p95Ms * 0.4}ms must stay below the observed CI min 5.385ms`);
});

test("#880: a missing baseline is a usage error (exit 2), not a silent pass", () => {
    const missing = runBench({}, ["--baseline", join(repoRoot, "scripts", "definitely-missing-baseline.json")]);
    assert.equal(missing.status, 2, `expected exit 2 for a missing baseline, got ${missing.status}\n${missing.stdout}${missing.stderr}`);
    assert.match(missing.stderr, /no baseline/, "the missing-baseline error must point at --update-baseline");
});

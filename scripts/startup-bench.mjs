// Issue #840: server cold-start regression bench.
//
// The #544 gate (scripts/profile-server-startup.mjs --gate) stops the clock at
// listen(); it says nothing about how long the server takes to actually answer
// a request once listening. This bench measures the full cold start the way a
// session experiences it: process spawn -> first HTTP 200 on GET /data (the
// benchmarks payload every canvas session loads), booted from the real
// startServer() with a throwaway COPILOT_HOME (same isolation as the test
// suites and the #309/#544 profiler).
//
// measurement anchor: performance.now() is anchored at process creation, so
// the child's t0 already includes node startup, module-graph import and the
// boot stages — the true cold-boot latency (same trick as the #544 gate's
// listenMs).
//
// Budget model (issue spec): a single soft threshold, env-tunable via
// STARTUP_BUDGET_MS (invalid/absent falls back to DEFAULT_BUDGET_MS). The
// bench boots the real server `--runs` times (default STARTUP_BENCH_RUNS or 3)
// and takes the WORST process-spawn -> first-200 measurement; worst-of-N keeps
// the gate honest about tail latency, as in #544. Exceeding the budget exits 1
// (a regression). Issue #857 calibrated the budget on CI samples and removed
// the job-level continue-on-error: the `startup-bench` job in
// .github/workflows/test.yml is now BLOCKING. Threshold + calibration data:
// docs/testing-ci.md (section 14).
//
// Usage:
//   npm run bench:startup
//   node scripts/startup-bench.mjs [--runs N]
//   STARTUP_BUDGET_MS=M  budget in ms (default 2000, calibrated on CI in #857)
//   STARTUP_BENCH_RUNS=N runs per bench (default 3)
//
// Exit codes (same convention as #275): 0 within budget, 1 budget breach or a
// failed boot probe, 2 usage error (bad option/env value).

import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Calibrated on CI (issue #857): 3 consecutive green startup-bench runs on
// main measured worst cold starts of 59.3 / 91.2 / 84.4 ms (worst 91.2 ms).
// The budget keeps a ~20x anti-flakiness headroom over the worst sample and
// mirrors the #544 gate's 2000 ms convention, so real regressions fail the
// blocking gate while runner variance stays green. Calibration data and run
// links: docs/testing-ci.md section 14.
const DEFAULT_BUDGET_MS = 2000;
const DEFAULT_RUNS = 3;
// Issue #555 lesson: bound the child probes so a regression that stalls the
// event loop fails fast instead of hanging until the CI job timeout.
const CHILD_TIMEOUT_MS = 60000;

function usageError(message) {
    console.error(`startup bench: ${message}`);
    process.exit(2);
}

function readBudgetMs() {
    const raw = process.env.STARTUP_BUDGET_MS;
    if (raw === undefined || raw === "") return DEFAULT_BUDGET_MS;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        usageError(`STARTUP_BUDGET_MS expects a positive number, got "${raw}"`);
    }
    return value;
}

function readRuns() {
    const i = process.argv.indexOf("--runs");
    if (i > 0) {
        const value = Number(process.argv[i + 1]);
        if (!Number.isInteger(value) || value <= 0) {
            usageError(`--runs expects a positive integer, got "${process.argv[i + 1]}"`);
        }
        return value;
    }
    const raw = process.env.STARTUP_BENCH_RUNS;
    if (raw === undefined || raw === "") return DEFAULT_RUNS;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
        usageError(`STARTUP_BENCH_RUNS expects a positive integer, got "${raw}"`);
    }
    return value;
}

/** Child mode: boot the real server and time until the first 200 on /data. */
async function runChild(home) {
    process.env.COPILOT_HOME = home;
    // performance.now() is anchored at process creation (see header).
    const t0 = performance.now();
    const { startServer } = await import(pathToFileURL(join(ROOT, "model-router", "server.mjs")).href);
    const entry = await startServer({
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: () => {},
    });
    const res = await fetch(`${entry.url}data`);
    const body = await res.text();
    const coldStartMs = performance.now() - t0;
    entry.server.closeAllConnections?.();
    await new Promise((resolveClose) => { entry.server.close(resolveClose); });
    process.stdout.write(JSON.stringify({ coldStartMs, status: res.status, bytes: body.length }));
}

/** One cold boot in an isolated child process; returns its coldStartMs. */
async function bootOnce() {
    const home = await mkdtemp(join(tmpdir(), "router-840-bench-"));
    try {
        // Throwaway COPILOT_HOME so the reconcile hook and routing reads never
        // touch the user's real artifacts (same isolation as profileBoot in
        // scripts/profile-server-startup.mjs).
        const artifacts = join(home, "extensions", "model-router", "artifacts");
        await mkdir(artifacts, { recursive: true });
        await writeFile(
            join(artifacts, "routing.json"),
            JSON.stringify({ version: 1, roles: {}, subagents: { agents: {} } })
        );
        const r = spawnSync(
            process.execPath,
            [fileURLToPath(import.meta.url), "--child", home],
            { encoding: "utf8", windowsHide: true, timeout: CHILD_TIMEOUT_MS }
        );
        if (r.error) {
            throw new Error(
                `boot child failed: timed out after ${CHILD_TIMEOUT_MS}ms (${r.error.message})`
            );
        }
        if (r.status !== 0) throw new Error(`boot child failed: ${r.stderr}`);
        const summary = JSON.parse(r.stdout.trim().split("\n").pop());
        if (summary.status !== 200) {
            throw new Error(`GET /data answered ${summary.status}, expected 200`);
        }
        return summary.coldStartMs;
    } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {});
    }
}

async function main() {
    if (process.argv.includes("--child")) return runChild(process.argv[2]);

    const budgetMs = readBudgetMs();
    const runs = readRuns();
    console.log(`startup bench (#840): ${runs} cold boot(s), budget ${budgetMs}ms (STARTUP_BUDGET_MS)`);
    const samples = [];
    for (let i = 0; i < runs; i += 1) {
        const ms = await bootOnce();
        samples.push(ms);
        console.log(`  boot ${i + 1}/${runs}: process spawn -> first 200 on /data ${ms.toFixed(1)}ms`);
    }
    const worst = Math.max(...samples);
    const verdict = worst <= budgetMs ? "PASS" : "FAIL";
    console.log(`  worst cold start: ${worst.toFixed(1)}ms vs ${budgetMs}ms budget -> ${verdict}`);
    if (verdict === "FAIL") {
        console.error(
            `startup bench: server cold start regressed past the ${budgetMs}ms budget ` +
                "(threshold and calibration: docs/testing-ci.md section 14)"
        );
        process.exit(1);
    }
    return undefined;
}

await main();

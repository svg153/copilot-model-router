// Issue #309: server startup profiling harness.
//
// Measures the loopback server's boot cost in two dimensions:
//   1. Per-module import time — each model-router module is dynamically
//      imported by an isolated `node -e` child, so no measurement warms the
//      cache of the next one (this is how the Round-14 modularization import
//      overhead is attributed across routes/sse/persistence).
//   2. End-to-end boot — a child process boots the real startServer() with
//      COPILOT_ROUTER_PROFILE_STARTUP=1 (server/profile.mjs emits one stderr
//      line per boot stage) and performs a first request, so the listen()→
//      first-request interval is covered too.
//
// Issue #544: --gate turns this script into a CI performance gate. Gate mode
// boots the real server in a child process once per --runs (default 3), takes
// the WORST (max) launch→listen measurement, and exits non-zero when it
// exceeds the conservative budget (--budget-ms, default 2000). The .github/
// workflows/test.yml job `startup-perf-gate` runs exactly this mode; the
// threshold and its calibration data live in docs/testing-ci.md section 10.
// Report-only mode (no --gate) keeps the original #309 diagnostics: the 500 ms
// reference budget is printed, never enforced, and the loose in-suite ceiling
// stays in model-router/test/server-startup-profile.test.mjs.
//
// Usage:
//   node scripts/profile-server-startup.mjs [--runs N]                  (report)
//   node scripts/profile-server-startup.mjs --gate [--runs N] [--budget-ms M]  (CI gate)

import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BUDGET_MS = 500; // reference budget from issue #309 (report, not a gate)
// Issue #555: hard ceiling on child probes. Without it, a regression that
// stalls the event loop before listen() would hang the CI gate indefinitely
// (until GitHub's default ~360 min job timeout). On timeout spawnSync kills
// the child and sets r.error (ETIMEDOUT); we turn that into a clear failure.
const CHILD_TIMEOUT_MS = 60000;

// Import order matters for interpretation: the first entry pays for shared
// node:* core modules (node:crypto via http.mjs), later ones show the
// marginal cost of each own module.
const MODULES = [
    "model-router/server/http.mjs",
    "model-router/server/profile.mjs",
    "model-router/server/sse.mjs",
    "model-router/routing.mjs",
    "model-router/renderer/index.mjs",
    "model-router/server/renderer-lazy.mjs",
    "model-router/server/routes.mjs",
    "model-router/server/persistence.mjs",
    "model-router/server.mjs",
];

/** Cold import cost of one module, measured in its own process. */
function measureImport(relPath) {
    const url = pathToFileURL(join(ROOT, relPath)).href;
    const code =
        "const t = performance.now(); await import(process.argv[1]); " +
        "process.stdout.write(String(performance.now() - t));";
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, url], {
        encoding: "utf8",
        windowsHide: true,
        timeout: CHILD_TIMEOUT_MS,
    });
    if (r.error) throw new Error(`import probe failed for ${relPath} (${r.error.message})`);
    if (r.status !== 0) throw new Error(`import probe failed for ${relPath}: ${r.stderr}`);
    return Number(r.stdout);
}

/** Boot the real server in a profiled child process and collect its report. */
async function profileBoot() {
    const home = await mkdtemp(join(tmpdir(), "router-309-profile-"));
    try {
        // Throwaway COPILOT_HOME so the reconcile hook and routing reads never
        // touch the user's real artifacts (same isolation as the test suites).
        const artifacts = join(home, "extensions", "model-router", "artifacts");
        await mkdir(artifacts, { recursive: true });
        await writeFile(
            join(artifacts, "routing.json"),
            JSON.stringify({ version: 1, roles: {}, subagents: { agents: {} } })
        );
        const t0 = performance.now();
        const r = spawnSync(
            process.execPath,
            [join(ROOT, "scripts", "profile-server-startup.mjs"), "--child", home],
            {
                encoding: "utf8",
                env: { ...process.env, COPILOT_ROUTER_PROFILE_STARTUP: "1" },
                windowsHide: true,
                timeout: CHILD_TIMEOUT_MS,
            }
        );
        const wallMs = performance.now() - t0;
        if (r.error) {
            throw new Error(
                `boot child failed: timed out after ${CHILD_TIMEOUT_MS}ms ` +
                    `(${r.error.message}) — likely an event-loop stall before listen() (#555)`
            );
        }
        if (r.status !== 0) throw new Error(`boot child failed: ${r.stderr}`);
        const summary = JSON.parse(r.stdout.trim().split("\n").pop());
        return { wallMs, summary, stages: r.stderr.split("\n").filter((l) => l.includes("startup profile:")) };
    } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {});
    }
}

/** Child mode: boot, make the first requests, print the machine-readable summary. */
async function runChild(home) {
    process.env.COPILOT_HOME = home;
    const t0 = performance.now();
    const { startServer } = await import(pathToFileURL(join(ROOT, "model-router", "server.mjs")).href);
    const importMs = performance.now() - t0;
    const entry = await startServer({
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: () => {},
    });
    const t1 = performance.now();
    // Issue #544 gate metric: process start → server listening. performance.now()
    // is anchored at process creation, so this is the true cold-boot latency
    // including node startup, module graph import and boot stages.
    const listenMs = t1;
    const routingRes = await fetch(`${entry.url}routing`);
    await routingRes.text();
    const firstReqMs = performance.now() - t1;
    const t2 = performance.now();
    const indexRes = await fetch(entry.url); // forces the deferred renderer import
    await indexRes.text();
    const indexReqMs = performance.now() - t2;
    entry.server.closeAllConnections?.();
    await new Promise((resolve) => { entry.server.close(resolve); });
    process.stdout.write(
        JSON.stringify({ importMs, listenMs, firstReqMs, indexReqMs, routingStatus: routingRes.status, indexStatus: indexRes.status })
    );
}

/**
 * Issue #544 CI gate: boot the real server in a child process `--runs` times
 * (default 3), take the WORST process-start→listening measurement and fail
 * (exit 1) when it exceeds `--budget-ms` (default GATE_BUDGET_MS). Worst-of-N
 * rather than a mean keeps the gate honest about tail latency; the budget
 * itself carries the anti-flakiness margin over the calibrated baseline
 * (docs/testing-ci.md section 10).
 */
const GATE_BUDGET_MS = 2000; // conservative CI ceiling: ~10x the calibrated cold-boot baseline
const GATE_RUNS = 3;

function readGateOption(flag, fallback) {
    const i = process.argv.indexOf(flag);
    if (i < 0) return fallback;
    const value = Number(process.argv[i + 1]);
    if (!Number.isFinite(value) || value <= 0) {
        console.error(`startup perf gate: ${flag} expects a positive number, got "${process.argv[i + 1]}"`);
        process.exit(2);
    }
    return value;
}

async function runGate() {
    const budgetMs = readGateOption("--budget-ms", GATE_BUDGET_MS);
    const runs = readGateOption("--runs", GATE_RUNS);
    console.log(`startup perf gate (#544): ${runs} cold boot(s), budget ${budgetMs}ms`);
    const samples = [];
    for (let i = 0; i < runs; i += 1) {
        const { summary } = await profileBoot();
        samples.push(summary.listenMs);
        console.log(`  boot ${i + 1}/${runs}: process start → listening ${summary.listenMs.toFixed(1)}ms`);
    }
    const worst = Math.max(...samples);
    const verdict = worst <= budgetMs ? "PASS" : "FAIL";
    console.log(`  worst boot: ${worst.toFixed(1)}ms vs ${budgetMs}ms budget → ${verdict}`);
    if (verdict === "FAIL") {
        console.error(
            `startup perf gate: server boot regressed past the ${budgetMs}ms budget ` +
                "(threshold and calibration: docs/testing-ci.md section 10)"
        );
        process.exit(1);
    }
    return undefined;
}

async function main() {
    if (process.argv.includes("--child")) return runChild(process.argv[2]);

    // Issue #544 CI gate mode: worst-of-N cold boots must stay under a
    // conservative budget. Threshold + calibration data: docs/testing-ci.md
    // section 10. Report-only mode is everything below this branch.
    if (process.argv.includes("--gate")) return runGate();

    const runs = (() => {
        const i = process.argv.indexOf("--runs");
        return i > 0 ? Math.max(1, Number(process.argv[i + 1]) || 1) : 3;
    })();

    console.log(`== per-module import cost (isolated processes, ms) ==`);
    const imports = [];
    for (const m of MODULES) {
        const samples = [];
        for (let i = 0; i < runs; i += 1) samples.push(measureImport(m));
        samples.sort((a, b) => a - b);
        const median = samples[Math.floor(samples.length / 2)];
        imports.push({ module: m, median });
        console.log(`  ${median.toFixed(1).padStart(7)}  ${m}`);
    }

    console.log(`\n== boot profile (child process, COPILOT_ROUTER_PROFILE_STARTUP=1) ==`);
    const best = await profileBoot();
    console.log(`  import server.mjs (child, cold graph): ${best.summary.importMs.toFixed(1)}ms`);
    for (const line of best.stages) console.log(`  ${line.replace("model-router startup profile:", "")}`);
    console.log(`  first GET /routing after listen: ${best.summary.firstReqMs.toFixed(1)}ms`);
    console.log(`  first GET / (renderer lazy-load): ${best.summary.indexReqMs.toFixed(1)}ms`);
    console.log(`  process spawn → exit wall time:   ${best.wallMs.toFixed(1)}ms`);
    const listening = best.stages.find((l) => l.includes(" listening "));
    const totalMs = listening ? Number(listening.match(/total=([\d.]+)ms/)[1]) : Number.NaN;
    const verdict = totalMs <= BUDGET_MS ? "WITHIN" : "OVER";
    console.log(`\nlisten stage total: ${totalMs.toFixed(1)}ms vs ${BUDGET_MS}ms budget → ${verdict} budget`);
    return undefined;
}

await main();

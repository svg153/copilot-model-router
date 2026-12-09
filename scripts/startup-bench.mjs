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
// Issue #880: request-path latency budgets — routing resolution + the
// save/apply HTTP round-trip. The #840/#857 cold-start gate stops the clock at
// the first GET /data 200; nothing gated what happens on EVERY request after
// that: healing the routing config's model pins (routing resolution) and the
// full save router -> apply router HTTP round-trip a session performs. A
// regression there used to pass unnoticed.
//
// Two new phases run after the cold-start gate:
//   routingResolution — normalizeRoutingModels() over a realistic routing
//       document (4 roles + 24 subagent pins, 162-model catalog with bare pins
//       that must heal) x N in-process iterations; p95 of the per-iteration
//       cost is the gated statistic.
//   httpRoundTrip     — POST /routers/save + POST /routers/apply over real
//       HTTP against a booted startServer() (throwaway COPILOT_HOME, same
//       isolation as the cold boot); p95 of the combined round-trip is gated.
//
// Budget model (#880 spec, adapted after CI follow-up):
//   routingResolution — ABSOLUTE p95 budget (default 10ms, ~40x the worst
//       observed p95). The phase is sub-millisecond and shared CI runners show
//       >2x run-to-run noise, so a relative band cannot be deterministic here;
//       the budget still catches real algorithmic regressions.
//   httpRoundTrip     — ASYMMETRIC relative band vs the committed baseline in
//       scripts/startup-bench.baseline.json, per platform: degradation is strict
//       at ±15% (default; tunable) and an improvement only breaches below
//       anchor × (1 − band-floor), floor 0.6 by default — hosted-runner hardware
//       variance is real even once the anchor matches the job runtime (issue
//       #899: 9 gated linux runs spanned p95 5.4–9.5ms, 1.76x), so symmetric
//       improvement bands produce false breaches. Baselines are strictly
//       per-platform AND per-runtime (win32 anchors are meaningless on Linux;
//       the linux anchor is calibrated on the CI job runtime, node v22.x —
//       #899): an uncalibrated platform exits 2.
// On a breach the phase is re-measured (default 2 retries) and any attempt
// landing inside the limit passes — best-of-N keeps runner variance from
// flaking the gate. Modes:
//   --calibrate        measure both phases once, print the samples as JSON,
//                      no cold boot and no gate (the CI sampling flow from the
//                      issue spec).
//   --update-baseline  measure once and rewrite the CURRENT platform's entry in
//                      scripts/startup-bench.baseline.json (other platforms kept).
//   --no-gate          measure, report, never fail on the gates.
// Methodology + calibration numbers: docs/testing-ci.md section 16.
//
// Usage:
//   npm run bench:startup
//   node scripts/startup-bench.mjs [--runs N]
//   STARTUP_BUDGET_MS=M  budget in ms (default 2000, calibrated on CI in #857)
//   STARTUP_BENCH_RUNS=N runs per bench (default 3)
//   #880 request-path options:
//   [--calibrate] [--update-baseline] [--no-gate] [--baseline PATH]
//   [--resolve-iters N | STARTUP_BENCH_RESOLVE_ITERS=N]   (default 100)
//   [--rt-iters N | STARTUP_BENCH_RT_ITERS=N]             (default 5)
//   [--rel-threshold F | STARTUP_BENCH_REL_THRESHOLD=F]   (default 0.15 = ±15% degradation)
//   [--band-floor F | STARTUP_BENCH_BAND_FLOOR=F]         (default 0.6: improvement breaches below anchor*0.4)
//   [--resolve-budget M | STARTUP_RESOLVE_BUDGET_MS=M]    (default 10ms absolute)
//   [--retries N | STARTUP_BENCH_RETRIES=N]               (default 2)
//
// Exit codes (same convention as #275): 0 within budget, 1 budget breach or a
// failed boot probe, 2 usage error (bad option/env value, missing baseline).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

// Issue #880 request-path defaults (see header + docs/testing-ci.md §16).
const DEFAULT_BASELINE_PATH = join(ROOT, "scripts", "startup-bench.baseline.json");
const DEFAULT_RESOLVE_ITERS = 100;
const DEFAULT_RT_ITERS = 5;
// http round-trip: fail when p95 moves >±15% vs the same-platform baseline anchor.
const DEFAULT_REL_THRESHOLD = 0.15;
// Asymmetric floor for the relative band: degradation stays strict at ±relThreshold,
// but an IMPROVEMENT only breaches below anchor*(1-bandFloor). Evidence: hosted
// runners vary by hardware even against an anchor calibrated on the job runtime —
// issue #899 collected 9 gated linux runs (ubuntu-latest, node v22.23.5) with
// httpRoundTrip p95 spanning 5.385–9.474ms (1.76x), which a symmetric ±15% band
// would flag as false breaches on both edges. History: the pre-#899 anchor was
// calibrated on WSL node v23 (12.0ms) while the job runs node 22/linux; #899
// recalibrated it to 10.5ms from the real runner data (baseline note + docs §16).
// With floor 0.6 the improvement breach line sits at anchor*0.4 (4.2ms here), so
// dramatic speedups are still caught and regressions stay strict at ±15%.
// Tunable via --band-floor / STARTUP_BENCH_BAND_FLOOR.
const DEFAULT_BAND_FLOOR = 0.6;
// routing-resolution: absolute p95 budget, not a relative band. The phase is
// sub-millisecond and CI runners show >2x run-to-run noise (issue #880 follow-up:
// attempts of 1.43x-2.57x vs the win32 anchor in a single CI run), so a ±15%
// band cannot be deterministic there; 10ms is ~40x the worst observed p95 and
// still catches real algorithmic regressions. Tunable via STARTUP_RESOLVE_BUDGET_MS.
const DEFAULT_RESOLVE_BUDGET_MS = 10;
const DEFAULT_RETRIES = 2; // extra measurement attempts before a breach fails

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

function readResolveBudgetMs() {
    const i = process.argv.indexOf("--resolve-budget");
    if (i > 0) {
        const value = Number(process.argv[i + 1]);
        if (!Number.isFinite(value) || value <= 0) {
            usageError(`--resolve-budget expects a positive number, got "${process.argv[i + 1]}"`);
        }
        return value;
    }
    const raw = process.env.STARTUP_RESOLVE_BUDGET_MS;
    if (raw === undefined || raw === "") return DEFAULT_RESOLVE_BUDGET_MS;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        usageError(`STARTUP_RESOLVE_BUDGET_MS expects a positive number, got "${raw}"`);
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

// --- issue #880 option readers ------------------------------------------------

function readFlagInt(flag, envName, fallback) {
    const i = process.argv.indexOf(flag);
    if (i > 0) {
        const value = Number(process.argv[i + 1]);
        if (!Number.isInteger(value) || value <= 0) {
            usageError(`${flag} expects a positive integer, got "${process.argv[i + 1]}"`);
        }
        return value;
    }
    const raw = process.env[envName];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
        usageError(`${envName} expects a positive integer, got "${raw}"`);
    }
    return value;
}

function readFlagNumber(flag, envName, fallback) {
    const i = process.argv.indexOf(flag);
    if (i > 0) {
        const value = Number(process.argv[i + 1]);
        if (!Number.isFinite(value) || value <= 0) {
            usageError(`${flag} expects a positive number, got "${process.argv[i + 1]}"`);
        }
        return value;
    }
    const raw = process.env[envName];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        usageError(`${envName} expects a positive number, got "${raw}"`);
    }
    return value;
}

function readBaselinePath() {
    const i = process.argv.indexOf("--baseline");
    if (i > 0 && process.argv[i + 1]) return resolve(process.argv[i + 1]);
    return DEFAULT_BASELINE_PATH;
}

// --- issue #880 synthetic datasets ---------------------------------------------
// A realistic-but-bounded catalog (4 providers x 40 models + the custom pair)
// and a routing document whose bare pins ("plan") must heal against it, so the
// resolution phase exercises the same normalizeRoutingModels path every
// routing read takes.

function buildLatencyProviders() {
    const providers = [{
        name: "custom",
        label: "Custom",
        id: "custom",
        models: [
            { id: "custom/plan", label: "Custom plan", vendor: "custom", tier: "mid", context: 128000, external: false, vendorSource: "snapshot" },
            { id: "custom/execute", label: "Custom execute", vendor: "custom", tier: "mid", context: 128000, external: false, vendorSource: "snapshot" },
        ],
    }];
    for (let p = 0; p < 4; p += 1) {
        const models = [];
        for (let m = 0; m < 40; m += 1) {
            models.push({
                id: `bench/provider-${p}/model-${m}`,
                label: `Bench model ${p}-${m}`,
                vendor: `vendor-${(m % 5) + 1}`,
                tier: ["cheap", "mid", "premium"][m % 3],
                context: 128000,
                external: m % 2 === 0,
                vendorSource: "snapshot",
            });
        }
        providers.push({ name: `provider-${p}`, label: `Provider ${p}`, id: `provider-${p}`, models });
    }
    return providers;
}

function buildLatencyRouting() {
    const agents = {};
    for (let i = 0; i < 24; i += 1) {
        agents[`bench-agent-${String(i).padStart(2, "0")}`] = {
            model: i % 2 === 0 ? "plan" : "custom/execute", // "plan" is a bare pin that heals to custom/plan
            effort: ["low", "medium", "high"][i % 3],
            policy: i % 2 === 0 ? "required" : "preferred",
        };
    }
    return {
        version: 1,
        roles: {
            orchestrate: { model: "custom/plan", effort: "high" },
            plan: { model: "plan", effort: "high" },
            execute: { model: "custom/execute", effort: "medium" },
            verify: { model: "custom/execute", effort: "low" },
        },
        subagents: { agents },
        activeRouter: "",
    };
}

// --- issue #880 measurement ------------------------------------------------------

/** Throwaway COPILOT_HOME for the in-process phases (routing + HTTP round-trip). */
async function makeLatencyHome() {
    const home = await mkdtemp(join(tmpdir(), "router-880-bench-"));
    // COPILOT_HOME MUST be set before ANY model-router module is imported:
    // persistence/paths.mjs derives ARTIFACT_DIR/ROUTERS_DIR at module load,
    // and measureRoutingResolution imports routing.mjs before the HTTP phase.
    // Setting it later silently pinned the real user home (issue #880 follow-up:
    // 500 on Linux where ~/.copilot/extensions/model-router does not exist).
    process.env.COPILOT_HOME = home;
    const artifacts = join(home, "extensions", "model-router", "artifacts");
    const routersDir = join(home, "extensions", "model-router", "routers");
    await mkdir(artifacts, { recursive: true });
    await mkdir(routersDir, { recursive: true });
    await writeFile(
        join(artifacts, "routing.json"),
        JSON.stringify({ version: 1, roles: {}, subagents: { agents: {} } })
    );
    return home;
}

/** p95 of a sample set (nearest-rank); the gated statistic for both phases. */
function p95Of(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const index = Math.max(0, Math.ceil(0.95 * sorted.length) - 1);
    return sorted[index];
}

/** routingResolution: normalizeRoutingModels() over the full routing document. */
async function measureRoutingResolution(iters) {
    const { normalizeRoutingModels } = await import(pathToFileURL(join(ROOT, "model-router", "routing.mjs")).href);
    const models = buildLatencyProviders().flatMap((provider) => provider.models);
    const routing = buildLatencyRouting();
    const op = () => {
        const healed = normalizeRoutingModels(routing, models);
        if (!healed || healed.version !== 1) {
            throw new Error("startup bench: routing resolution returned an unexpected document");
        }
    };
    await op(); // warm-up: JIT the healing path
    const samples = [];
    for (let i = 0; i < iters; i += 1) {
        const t0 = performance.now();
        op();
        samples.push(performance.now() - t0);
    }
    return samples;
}

/** httpRoundTrip: POST /routers/save + POST /routers/apply over real HTTP. */
async function measureHttpRoundTrip(home, iters) {
    // COPILOT_HOME was already pointed at `home` by makeLatencyHome(); modules
    // loaded here (and any earlier import of routing.mjs) resolve paths at
    // module load, so it can never be set later than that.
    const routingUrl = pathToFileURL(join(ROOT, "model-router", "routing.mjs")).href;
    const serverUrl = pathToFileURL(join(ROOT, "model-router", "server.mjs")).href;
    const { setDefaultCatalogLoader } = await import(routingUrl);
    const providers = buildLatencyProviders();
    // save/apply validate pins against detectedCatalog(); feed it the same
    // providers the server's fetchCatalog returns so nothing is "unresolved".
    setDefaultCatalogLoader(async () => providers);
    const { startServer } = await import(serverUrl);
    const entry = await startServer({
        fetchCatalog: async () => ({ providers, source: "bench", fetchedAt: "" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        // Surface request-path failures: a swallowed 500 with no cause makes CI
        // diagnosis guesswork (issue #880 follow-up).
        logError: (msg, error) => console.error(`[startup-bench] server error: ${msg}${error && error.stack ? `\n${error.stack}` : ""}`),
    });
    const routerBody = JSON.stringify({
        version: 1,
        name: "bench-latency",
        switching: "manual",
        routes: [{ name: "plan", models: ["custom/plan"] }],
    });
    const applyBody = JSON.stringify({ name: "bench-latency" });
    const post = async (path, body) => {
        const res = await fetch(`${entry.url}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-router-token": entry.token },
            body,
        });
        const text = await res.text();
        if (res.status !== 200) {
            throw new Error(`startup bench: POST ${path} answered ${res.status}: ${text.slice(0, 300)}`);
        }
    };
    try {
        await post("routers/save", routerBody); // warm-up: JIT + first-write path
        await post("routers/apply", applyBody);
        const samples = [];
        for (let i = 0; i < iters; i += 1) {
            const t0 = performance.now();
            await post("routers/save", routerBody);
            await post("routers/apply", applyBody);
            samples.push(performance.now() - t0);
        }
        return samples;
    } finally {
        entry.server.closeAllConnections?.();
        await new Promise((resolveClose) => { entry.server.close(resolveClose); });
    }
}

/** Measure both #880 phases once each against a throwaway home; returns samples. */
async function measureLatencySamples({ resolveIters, rtIters }) {
    const home = await makeLatencyHome();
    try {
        const routingSamples = await measureRoutingResolution(resolveIters);
        const httpSamples = await measureHttpRoundTrip(home, rtIters);
        return { routingSamples, httpSamples };
    } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {});
    }
}

/**
 * Run one gated phase: measure, and on a breach re-measure up to `retries`
 * extra times — any attempt inside the limit passes (best-of-N), otherwise the
 * closest attempt reports the breach. Two gate modes:
 *   - "budget": absolute p95 ceiling (p95Ms <= budgetMs);
 *   - "band":   relative ±relThreshold around the same-platform baseline p95.
 */
async function runGatedPhase(name, measure, limit, { mode, relThreshold, bandFloor, retries }) {
    const attempts = [];
    let closest = null;
    const distance = (p95Ms) => mode === "band" ? Math.abs(p95Ms / limit - 1) : Math.max(0, p95Ms - limit);
    const inLimit = (p95Ms) => mode === "band"
        ? (p95Ms / limit <= 1 + relThreshold && p95Ms / limit >= 1 - bandFloor)
        : p95Ms <= limit;
    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
        const samples = await measure();
        const p95Ms = p95Of(samples);
        attempts.push({ attempt, p95Ms, distance: distance(p95Ms) });
        if (inLimit(p95Ms)) {
            return { name, p95Ms, attempts, verdict: "ok" };
        }
        if (!closest || distance(p95Ms) < distance(closest.p95Ms)) {
            closest = { p95Ms };
        }
    }
    return { name, p95Ms: closest.p95Ms, attempts, verdict: "BREACH" };
}

function loadBaseline(baselinePath) {
    if (!existsSync(baselinePath)) {
        console.error(`startup bench: no baseline at ${baselinePath} — create it with ` +
            "`node scripts/startup-bench.mjs --update-baseline`, or pass --no-gate for a report-only run.");
        process.exit(2);
    }
    let baseline;
    try {
        baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
    } catch (error) {
        console.error(`startup bench: baseline ${baselinePath} is not valid JSON (${error.message})`);
        process.exit(2);
    }
    return baseline;
}

/**
 * Resolve the baseline entry for the current platform. Baselines are strictly
 * per-platform: a win32 anchor is meaningless on Linux CI (sub-millisecond
 * routing phases and HTTP stacks differ by runtime), so an uncalibrated
 * platform is a usage error, never a cross-platform comparison.
 */
function platformBaseline(baseline, phaseName) {
    const platforms = baseline.platforms;
    const entry = platforms && typeof platforms === "object" ? platforms[process.platform] : undefined;
    if (!entry) {
        const known = platforms && typeof platforms === "object" ? Object.keys(platforms).join(", ") : "(none)";
        console.error(`startup bench: baseline has no entry for platform "${process.platform}" (have: ${known}) — ` +
            "run --update-baseline on this platform and commit the entry, or pass --no-gate.");
        process.exit(2);
    }
    const p95Ms = entry.phases?.[phaseName]?.p95Ms;
    if (typeof p95Ms !== "number" || p95Ms <= 0) {
        console.error(`startup bench: baseline for "${process.platform}" has no valid p95Ms for phase "${phaseName}" — ` +
            "regenerate it with --update-baseline.");
        process.exit(2);
    }
    return p95Ms;
}

function writeBaseline(baselinePath, { rtIters, httpP95 }) {
    let existing = {};
    if (existsSync(baselinePath)) {
        try {
            existing = JSON.parse(readFileSync(baselinePath, "utf8"));
        } catch {
            existing = {}; // corrupt file: start fresh rather than fail calibration
        }
    }
    const platforms = existing.platforms && typeof existing.platforms === "object" ? existing.platforms : {};
    platforms[process.platform] = {
        node: process.version,
        generatedAt: new Date().toISOString(),
        phases: {
            httpRoundTrip: { p95Ms: httpP95, iters: rtIters },
        },
    };
    const payload = {
        "//": "Request-path latency baseline (issue #880). Per-platform anchors: the gate compares " +
            "p95 only against the entry for the CURRENT platform. Regenerate per platform after an " +
            "intentional request-path change: node scripts/startup-bench.mjs --update-baseline",
        generatedAt: new Date().toISOString(),
        platforms,
    };
    writeFileSync(baselinePath, JSON.stringify(payload, null, 2) + "\n");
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
    const calibrate = process.argv.includes("--calibrate");
    const updateBaseline = process.argv.includes("--update-baseline");
    const noGate = process.argv.includes("--no-gate");
    const baselinePath = readBaselinePath();
    const resolveIters = readFlagInt("--resolve-iters", "STARTUP_BENCH_RESOLVE_ITERS", DEFAULT_RESOLVE_ITERS);
    const rtIters = readFlagInt("--rt-iters", "STARTUP_BENCH_RT_ITERS", DEFAULT_RT_ITERS);
    const relThreshold = readFlagNumber("--rel-threshold", "STARTUP_BENCH_REL_THRESHOLD", DEFAULT_REL_THRESHOLD);
    const bandFloor = readFlagNumber("--band-floor", "STARTUP_BENCH_BAND_FLOOR", DEFAULT_BAND_FLOOR);
    if (bandFloor >= 1) {
        usageError(`--band-floor / STARTUP_BENCH_BAND_FLOOR must be < 1 (fraction of the anchor), got ${bandFloor}`);
    }
    const resolveBudget = readResolveBudgetMs();
    const retries = (() => {
        const i = process.argv.indexOf("--retries");
        if (i > 0) {
            const value = Number(process.argv[i + 1]);
            if (!Number.isInteger(value) || value < 0) {
                usageError(`--retries expects a non-negative integer, got "${process.argv[i + 1]}"`);
            }
            return value;
        }
        const raw = process.env.STARTUP_BENCH_RETRIES;
        if (raw === undefined || raw === "") return DEFAULT_RETRIES;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0) {
            usageError(`STARTUP_BENCH_RETRIES expects a non-negative integer, got "${raw}"`);
        }
        return value;
    })();

    // --- calibration mode (#880): sample the request-path phases, no gate -----
    if (calibrate) {
        const { routingSamples, httpSamples } = await measureLatencySamples({ resolveIters, rtIters });
        const round = (values) => values.map((v) => Number(v.toFixed(3)));
        const report = {
            issue: 880,
            generatedAt: new Date().toISOString(),
            node: process.version,
            platform: process.platform,
            routingResolution: { iters: resolveIters, p95Ms: Number(p95Of(routingSamples).toFixed(3)), samples: round(routingSamples) },
            httpRoundTrip: { iters: rtIters, p95Ms: Number(p95Of(httpSamples).toFixed(3)), samples: round(httpSamples) },
        };
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return undefined;
    }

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

    // --- issue #880 request-path phases ----------------------------------------
    console.log(`startup bench (#880): routing resolution x${resolveIters}, save+apply round-trips x${rtIters}`);
    const home = await makeLatencyHome();
    try {
        if (updateBaseline) {
            const httpP95 = p95Of(await measureHttpRoundTrip(home, rtIters));
            writeBaseline(baselinePath, { rtIters, httpP95 });
            console.log(`  http round-trip p95 ${httpP95.toFixed(3)}ms (platform ${process.platform}, node ${process.version})`);
            console.log(`baseline written to ${baselinePath} (platforms: ${Object.keys(JSON.parse(readFileSync(baselinePath, "utf8")).platforms).join(", ")})`);
            return undefined;
        }

        const baseline = noGate ? null : loadBaseline(baselinePath);
        // routingResolution: absolute p95 budget (sub-ms phase; relative bands
        // are not deterministic on shared CI runners — see DEFAULT_RESOLVE_BUDGET_MS).
        // httpRoundTrip: relative ±band against the same-platform baseline anchor.
        const httpBaselineP95 = baseline ? platformBaseline(baseline, "httpRoundTrip") : null;
        const phaseSpecs = [
            {
                label: "routing-resolution",
                measure: () => measureRoutingResolution(resolveIters),
                limit: resolveBudget,
                mode: "budget",
                limitNote: `budget ${resolveBudget.toFixed(3)}ms`,
            },
            {
                label: "http-round-trip (save+apply)",
                measure: () => measureHttpRoundTrip(home, rtIters),
                limit: httpBaselineP95,
                mode: "band",
                limitNote: httpBaselineP95 !== null
                    ? `baseline ${httpBaselineP95.toFixed(3)}ms (${process.platform})`
                    : "no baseline (report-only)",
            },
        ];
        let breaches = 0;
        for (const spec of phaseSpecs) {
            if (!baseline) {
                const p95Ms = p95Of(await spec.measure());
                console.log(`  ${spec.label.padEnd(28)} p95 ${p95Ms.toFixed(3)}ms  [report]`);
                continue;
            }
            const result = await runGatedPhase(spec.label, spec.measure, spec.limit, { mode: spec.mode, relThreshold, bandFloor, retries });
            const band = spec.mode === "band"
                ? `±${(relThreshold * 100).toFixed(0)}% degradation / improvement floor -${(bandFloor * 100).toFixed(0)}%`
                : "absolute";
            const inLimitCount = result.attempts.filter((a) =>
                spec.mode === "band"
                    ? (a.p95Ms / spec.limit <= 1 + relThreshold && a.p95Ms / spec.limit >= 1 - bandFloor)
                    : a.p95Ms <= spec.limit
            ).length;
            const attemptsNote = result.attempts.length > 1 ? `, ${inLimitCount}/${result.attempts.length} attempts in limit` : "";
            const ratioNote = spec.mode === "band" ? ` (${(result.p95Ms / spec.limit).toFixed(2)}x, ${band}${attemptsNote})`
                : ` (${band}${attemptsNote})`;
            console.log(`  ${spec.label.padEnd(28)} p95 ${result.p95Ms.toFixed(3)}ms vs ${spec.limitNote}${ratioNote} -> [${result.verdict}]`);
            if (result.verdict === "BREACH") {
                breaches += 1;
                for (const attempt of result.attempts) {
                    console.error(`    attempt ${attempt.attempt}: p95 ${attempt.p95Ms.toFixed(3)}ms`);
                }
            }
        }
        if (breaches) {
            console.error(
                `startup bench: ${breaches} request-path phase(s) breached their limit vs ${baselinePath} ` +
                    `after retries — failing (methodology + calibration: docs/testing-ci.md section 16)`
            );
            process.exit(1);
        }
    } finally {
        await rm(home, { recursive: true, force: true }).catch(() => {});
        delete process.env.COPILOT_HOME;
    }
    return undefined;
}

await main();

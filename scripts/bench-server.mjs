// Issue #804: server hot-path performance bench with soft/hard budgets.
//
// The renderer bench (#789) budgets the client render flows, but the server
// hot paths named in the issue had no budget at all: the routing.json
// load+validation on boot and on every save, the "/" document render (with
// the #787 in-process cache), and the bulk router upsert used by the profile
// import. A regression there used to pass unnoticed because the unit tests
// only check correctness, not cost.
//
// This script measures the flows in-process against a throwaway COPILOT_HOME
// (temp dir, no real config touched) using the REAL shipped server code:
// createRequestHandler() from model-router/server/routes.mjs over MockReq/
// MockRes fakes (same technique as router-bulk-profiles.test.mjs), plus
// loadRouting() from model-router/routing.mjs. No sockets, no browser, zero
// dependencies — deterministic like the renderer bench (performance.now()
// medians, warm-up call, no timing-sensitive sleeps).
//
// Flows (issue spec):
//   loadRoutingValidate — loadRouting() on a bulk routing.json (4 roles +
//                         40 subagent pins, 960-model catalog for validation)
//   getRootUncached     — GET / with a fresh handler per iteration, so the
//                         #787 rootHtmlCache always misses: full renderHtml
//                         + CSP inline-hash computation
//   getRootCached       — GET / on a single handler, warm: the root HTML
//                         cache hit path (fingerprint unchanged)
//   bulkUpsert200       — POST /routers/import-bulk with a 200-router
//                         profile (the DEFAULT_BULK_IMPORT_MAX_ITEMS cap)
//
// Order matters: bulkUpsert200 runs LAST because writing 200 router files
// changes the routers revision, which would invalidate the cached GET /
// fingerprint mid-measurement.
//
// Budgets (docs/testing-ci.md section 13):
//   SOFT  median > SOFT_FACTOR x baseline  -> prints a warning, exit 0
//   HARD  median > HARD_FACTOR x baseline  -> exit 1
// HARD_FACTOR defaults to 3 (the issue's "fallar si >3x baseline"); the soft
// factor is a tighter early-warning band. The baseline lives in
// scripts/bench-server.baseline.json (committed, generated with node 22 to
// match the CI job — lesson from #806); regenerate it with:
//   node scripts/bench-server.mjs --update-baseline
//
// Usage:
//   npm run bench:server
//   node scripts/bench-server.mjs [--iters N] [--soft-factor F] [--hard-factor F]
//       [--baseline PATH] [--update-baseline] [--no-gate] [--flow NAME]
//   BENCH_SERVER_ITERS=N is honoured when --iters is absent.
//   BENCH_SERVER_BULK_ROUTERS=N shrinks the bulkUpsert200 dataset (default
//   200); the contract test uses a small value so the suite stays fast on CI.
//
// Exit codes (same convention as #275): 0 clean (soft warnings allowed),
// 1 hard budget breach, 2 usage error (missing baseline, bad option value).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_BASELINE = resolve(REPO_ROOT, "scripts", "bench-server.baseline.json");

// Dataset sizes: the issue asks for a bulk routing.json load, and the bulk
// upsert at the server's own cap (DEFAULT_BULK_IMPORT_MAX_ITEMS = 200). The
// catalog mirrors the renderer bench (12 x 80) so routing validation runs
// against a realistic model list, plus the two custom pins the routing file
// and the bulk profile use.
const CATALOG_PROVIDERS = 12;
const CATALOG_MODELS_PER_PROVIDER = 80; // 960 models total
const ROUTING_SUBAGENTS = 40;
// Shrinking below 200 makes the flow contract-only (not comparable to the
// committed baseline); only the test harness does this.
const BULK_IMPORT_ROUTERS = Number.parseInt(process.env.BENCH_SERVER_BULK_ROUTERS ?? "", 10) || 200;

// 3 (not the renderer bench's 5): bulkUpsert200 dominates the runtime — each
// saveRouter re-snapshots the whole routers directory, so a 200-item import
// costs ~100k filesystem ops (O(n^2) in the item count) and takes tens of
// seconds on Windows. Keep the default low so the CI job stays well inside its
// 10-minute budget; raise --iters for a tighter median when tuning budgets.
const DEFAULT_ITERS = 3;
const DEFAULT_SOFT_FACTOR = 1.5;
const DEFAULT_HARD_FACTOR = 3;
const BENCH_TOKEN = "benchtoken";

// --- synthetic datasets -----------------------------------------------------

function buildProviders() {
    const providers = [{
        name: "custom",
        label: "Custom",
        id: "custom",
        models: [
            { id: "custom/plan", label: "Custom plan", vendor: "custom", tier: "mid", context: 128000, external: false, vendorSource: "snapshot" },
            { id: "custom/execute", label: "Custom execute", vendor: "custom", tier: "mid", context: 128000, external: false, vendorSource: "snapshot" },
        ],
    }, {
        // The built-in subagent pins default to the bare "qwen3.8-flash" id
        // (defaults.mjs); include it so loadRoutingValidate does not print
        // "pin not confirmed by the catalog" warnings on every run.
        name: "bench-external",
        label: "Bench external",
        id: "bench-external",
        models: [
            { id: "qwen3.8-flash", label: "Qwen 3.8 flash", vendor: "bench", tier: "cheap", context: 128000, external: true, vendorSource: "snapshot" },
        ],
    }];
    for (let p = 0; p < CATALOG_PROVIDERS; p += 1) {
        const models = [];
        for (let m = 0; m < CATALOG_MODELS_PER_PROVIDER; m += 1) {
            models.push({
                id: `bench/provider-${p}/model-${m}`,
                label: `Bench model ${p}-${m}`,
                vendor: `vendor-${(m % 5) + 1}`,
                tier: ["cheap", "mid", "premium"][m % 3],
                context: 128000 + (m % 4) * 64000,
                external: m % 2 === 0,
                vendorSource: "snapshot",
            });
        }
        providers.push({ name: `provider-${p}`, label: `Provider ${p}`, id: `provider-${p}`, models });
    }
    return providers;
}

function buildRoutingDocument() {
    const agents = {};
    for (let i = 0; i < ROUTING_SUBAGENTS; i += 1) {
        agents[`bench-agent-${String(i).padStart(2, "0")}`] = {
            model: i % 2 === 0 ? "custom/plan" : "custom/execute",
            effort: ["low", "medium", "high"][i % 3],
            policy: i % 2 === 0 ? "required" : "preferred",
        };
    }
    return {
        version: 1,
        roles: {
            orchestrate: { model: "custom/plan", effort: "high" },
            plan: { model: "custom/plan", effort: "high" },
            execute: { model: "custom/execute", effort: "medium" },
            verify: { model: "custom/execute", effort: "low" },
        },
        subagents: { agents },
        activeRouter: "",
    };
}

function buildBulkProfile() {
    const routers = [];
    for (let i = 0; i < BULK_IMPORT_ROUTERS; i += 1) {
        routers.push({
            version: 1,
            name: `bench-bulk-${String(i).padStart(3, "0")}`,
            displayName: `Bench bulk router ${i}`,
            switching: i % 2 === 0 ? "auto" : "manual",
            priority: i + 1,
            routes: [{
                name: "default",
                models: ["custom/plan"],
                effort: i % 3 === 0 ? "high" : "medium",
            }],
        });
    }
    return {
        format: "copilot-model-router-bulk-router-profile",
        version: 1,
        exportedAt: "2026-12-08T00:00:00.000Z",
        routers,
    };
}

// --- MockReq/MockRes (copied from router-bulk-profiles.test.mjs) -------------

class MockRes extends EventEmitter {
    constructor() {
        super();
        this.statusCode = 0;
        this.headers = {};
        this.chunks = [];
        this.headersSent = false;
        this.writableEnded = false;
    }
    writeHead(status, headers = {}) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        this.headersSent = true;
        return this;
    }
    write(chunk) { this.chunks.push(String(chunk)); return true; }
    end(chunk) {
        if (chunk != null) this.chunks.push(chunk.toString("utf8"));
        this.writableEnded = true;
        this.emit("finish");
        return this;
    }
    get body() { return this.chunks.join(""); }
    get json() { try { return JSON.parse(this.body); } catch { return null; } }
}

class MockReq extends EventEmitter {
    constructor({ method = "GET", url = "/", headers = {}, body = null } = {}) {
        super();
        this.method = method;
        this.url = url;
        this.headers = headers;
        this.destroyed = false;
        if (body != null) setImmediate(() => { this.emit("data", Buffer.from(body)); this.emit("end"); });
    }
    setTimeout() { return this; }
    destroy() { this.destroyed = true; }
}

function expectOk(flowName, res) {
    if (res.statusCode !== 200) {
        throw new Error(`bench-server: ${flowName} got HTTP ${res.statusCode}: ${res.body.slice(0, 400)}`);
    }
    return res;
}

// --- flows --------------------------------------------------------------------
// setup() runs once per flow; the returned op() is what gets timed. Flows are
// measured in array order (bulkUpsert200 last — see header comment).

async function buildFlows() {
    const { setDefaultCatalogLoader, loadRouting } = await import("../model-router/routing.mjs");
    const { createRequestHandler } = await import("../model-router/server/routes.mjs");
    const providers = buildProviders();

    const artifacts = join(process.env.BENCH_HOME, "extensions", "model-router", "artifacts");
    const ctx = () => ({
        entry: { clients: new Set(), heartbeats: new Map(), token: BENCH_TOKEN, boundPort: 0 },
        fetchCatalog: async () => ({ providers, source: "bench", fetchedAt: "2026-12-08T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        reportUnexpected: () => {},
        notifyAfterPersist: async () => ({ applied: true, warning: "", warningCode: "" }),
        withDegraded: (diag) => ({ ...(diag ?? {}), degraded: [] }),
        broadcastRoutersDepth: async () => {},
        requestTimeoutMs: 0,
        sseMaxConnections: 4,
        sseHeartbeatsMs: 20_000,
        sseRetryMs: 3_000,
        vendorDir: artifacts,
    });

    return {
        setDefaultCatalogLoader,
        loadRouting,
        providers,
        buildHandler: createRequestHandler,
        makeCtx: ctx,
    };
}

// --- measurement ----------------------------------------------------------------

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

async function measureFlow(op, iters) {
    await op(); // warm-up: JIT the handlers and prime the lazy renderer import
    const samples = [];
    for (let i = 0; i < iters; i += 1) {
        const t0 = performance.now();
        await op();
        samples.push(performance.now() - t0);
    }
    return median(samples);
}

// --- CLI ------------------------------------------------------------------------

function readNumberOption(flag, fallback, { integer = false } = {}) {
    const i = process.argv.indexOf(flag);
    if (i < 0) return fallback;
    const raw = process.argv[i + 1];
    const value = integer ? Number.parseInt(raw, 10) : Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        console.error(`bench-server: ${flag} expects a ${integer ? "positive integer" : "positive number"}, got "${raw}"`);
        process.exit(2);
    }
    return value;
}

function readFlowFilter() {
    const names = [];
    for (let i = 0; i < process.argv.length; i += 1) {
        if (process.argv[i] === "--flow" && process.argv[i + 1]) names.push(process.argv[i + 1]);
    }
    return names;
}

async function main() {
    const iters = readNumberOption("--iters",
        Number.parseInt(process.env.BENCH_SERVER_ITERS ?? "", 10) || DEFAULT_ITERS,
        { integer: true });
    const softFactor = readNumberOption("--soft-factor", DEFAULT_SOFT_FACTOR);
    const hardFactor = readNumberOption("--hard-factor", DEFAULT_HARD_FACTOR);
    if (hardFactor < softFactor) {
        console.error(`bench-server: --hard-factor (${hardFactor}) must be >= --soft-factor (${softFactor})`);
        process.exit(2);
    }
    const baselinePath = (() => {
        const i = process.argv.indexOf("--baseline");
        return i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : DEFAULT_BASELINE;
    })();
    const updateBaseline = process.argv.includes("--update-baseline");
    const noGate = process.argv.includes("--no-gate");
    const filter = readFlowFilter();

    const ALL_FLOWS = ["loadRoutingValidate", "getRootUncached", "getRootCached", "bulkUpsert200"];
    const flows = filter.length ? ALL_FLOWS.filter((f) => filter.includes(f)) : ALL_FLOWS;
    if (!flows.length) {
        console.error(`bench-server: unknown --flow name(s): ${filter.join(", ")} ` +
            `(available: ${ALL_FLOWS.join(", ")})`);
        process.exit(2);
    }

    let baseline = null;
    if (!noGate && !updateBaseline) {
        if (!existsSync(baselinePath)) {
            console.error(`bench-server: no baseline at ${baselinePath} — create it with ` +
                "`node scripts/bench-server.mjs --update-baseline`, or pass --no-gate for a report-only run.");
            process.exit(2);
        }
        try {
            baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
        } catch (error) {
            console.error(`bench-server: baseline ${baselinePath} is not valid JSON (${error.message})`);
            process.exit(2);
        }
    }

    // Throwaway COPILOT_HOME before importing anything that resolves paths at
    // module load (ROUTING_FILE / ROUTERS_DIR in routing-persistence.mjs).
    const home = await mkdtemp(join(tmpdir(), "model-router-bench-server-"));
    process.env.BENCH_HOME = home;
    process.env.COPILOT_HOME = home;
    try {
        const extensions = join(home, "extensions", "model-router");
        const artifacts = join(extensions, "artifacts");
        const routersDir = join(extensions, "routers");
        await mkdir(artifacts, { recursive: true });
        await mkdir(routersDir, { recursive: true });
        await writeFile(join(artifacts, "routing.json"), JSON.stringify(buildRoutingDocument()));

        const kit = await buildFlows();
        kit.setDefaultCatalogLoader(async () => kit.providers);

        const bulkProfile = buildBulkProfile();
        const bulkBody = JSON.stringify(bulkProfile);

        const opByFlow = {
            loadRoutingValidate: () => {
                return async () => {
                    const routing = await kit.loadRouting(kit.providers);
                    if (!routing || routing.version !== 1) throw new Error("bench-server: loadRouting returned an unexpected document");
                };
            },
            getRootUncached: () => {
                return async () => {
                    // Fresh handler per iteration: the #787 cache is per-handler,
                    // so this always pays the full renderHtml + CSP hash cost.
                    const handler = kit.buildHandler(kit.makeCtx());
                    const req = new MockReq({ url: "/" });
                    const res = new MockRes();
                    await handler(req, res);
                    expectOk("getRootUncached", res);
                };
            },
            getRootCached: () => {
                let handler = null;
                return async () => {
                    if (!handler) handler = kit.buildHandler(kit.makeCtx());
                    const req = new MockReq({ url: "/" });
                    const res = new MockRes();
                    await handler(req, res);
                    expectOk("getRootCached", res);
                };
            },
            bulkUpsert200: () => {
                const handler = kit.buildHandler(kit.makeCtx());
                return async () => {
                    const req = new MockReq({
                        method: "POST",
                        url: "/routers/import-bulk",
                        headers: { "x-router-token": BENCH_TOKEN },
                        body: bulkBody,
                    });
                    const res = new MockRes();
                    await handler(req, res);
                    expectOk("bulkUpsert200", res);
                };
            },
        };

        console.log(`server bench (#804): ${flows.length} flow(s), ${iters} iteration(s) each`);
        if (!noGate) console.log(`budgets: soft ${softFactor}x (warn), hard ${hardFactor}x (fail)`);

        const results = [];
        let softBreaches = 0;
        let hardBreaches = 0;
        for (const name of flows) {
            const op = opByFlow[name]();
            const medianMs = await measureFlow(op, iters);
            const line = { name, medianMs };
            let verdict = "report";
            if (baseline && typeof baseline.flows?.[name]?.medianMs === "number") {
                const ratio = medianMs / baseline.flows[name].medianMs;
                line.baselineMs = baseline.flows[name].medianMs;
                line.ratio = ratio;
                if (ratio > hardFactor) {
                    verdict = "HARD BREACH";
                    hardBreaches += 1;
                } else if (ratio > softFactor) {
                    verdict = "soft warning";
                    softBreaches += 1;
                } else {
                    verdict = "ok";
                }
            } else if (baseline && !noGate) {
                console.error(`bench-server: baseline has no medianMs for flow "${name}" — ` +
                    "regenerate it with --update-baseline.");
                process.exit(2);
            }
            results.push({ ...line, verdict });
        }

        for (const r of results) {
            const base = r.baselineMs !== undefined
                ? `  baseline ${r.baselineMs.toFixed(2)} ms, ratio ${r.ratio.toFixed(2)}x`
                : "";
            console.log(`  ${r.name.padEnd(24)} median ${r.medianMs.toFixed(2)} ms${base}  [${r.verdict}]`);
        }

        if (updateBaseline) {
            const payload = {
                "//": "Server hot-path perf baseline (issue #804). Regenerate with node 22 (CI parity, lesson #806) after an intentional server change: node scripts/bench-server.mjs --update-baseline",
                generatedAt: new Date().toISOString(),
                iters,
                node: process.version,
                flows: Object.fromEntries(results.map((r) => [r.name, { medianMs: r.medianMs }])),
            };
            writeFileSync(baselinePath, JSON.stringify(payload, null, 2) + "\n");
            console.log(`baseline written to ${baselinePath}`);
            return 0;
        }

        if (hardBreaches) {
            console.error(`bench-server: ${hardBreaches} flow(s) breached the HARD budget ` +
                `(>${hardFactor}x baseline) — failing. Thresholds and calibration: docs/testing-ci.md section 13.`);
            return 1;
        }
        if (softBreaches) {
            console.warn(`bench-server: ${softBreaches} flow(s) over the SOFT budget (>${softFactor}x baseline) — warning only.`);
        }
        return 0;
    } finally {
        await rm(home, { recursive: true, force: true });
        delete process.env.BENCH_HOME;
    }
}

main().catch((error) => {
    console.error(`bench-server: ${error.stack || error.message}`);
    process.exit(1);
});

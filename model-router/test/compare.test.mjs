// Issue #943: the cost/latency model comparator. Pins, in order:
//   1. the pure merge module (compare.mjs): catalog rows + #919 latency
//      snapshot → one row per model, dedupe by id, probe OFF → latencyMs null,
//      junk inputs dropped instead of throwing or leaking NaN;
//   2. the endpoint itself through createRequestHandler: token-guarded 401,
//      no-store (#107), merged 200 payload with the live latency snapshot,
//      and the probe-OFF contract the renderer displays as «n/d».
import assert from "node:assert/strict";
import * as module from "node:module";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

// Throwaway COPILOT_HOME before importing, exactly like diagnostics.test.mjs.
const home = await mkdtemp(join(tmpdir(), "model-router-943-compare-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const { buildModelComparison, buildLatencyTrend, LATENCY_TREND_SPARK_SAMPLES } = await import("../compare.mjs");
const {
    recordLatencySnapshot,
    resetFailoverTrailStore,
} = await import("../failover-trail-store.mjs");
const { DEFAULT_ROUTE_RATE_LIMITS } = await import("../server/http.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");

after(async () => { await removeTempDir(home); });

const CATALOG = [{
    id: "provider-a",
    label: "Provider A",
    models: [
        { id: "provider-a/model-one", label: "Model One", vendor: "Alpha", cost: { input: 3, output: 15 } },
        { id: "provider-a/model-two", label: "Model Two", vendor: "Alpha", cost: { input: 0.1, output: 0.2 } },
        { id: "provider-a/model-no-cost", label: "No Cost" },
    ],
}];

// --- 1. Pure merge module -------------------------------------------------------

test("buildModelComparison: merges catalog rows with the latency snapshot", () => {
    const { models } = buildModelComparison(CATALOG, [
        { model: "provider-a/model-one", latencyMs: 812 },
        { model: "provider-a/model-nope", latencyMs: 5 },
    ]);
    assert.equal(models.length, 3, "only catalog models appear; probe-only ids are not added");
    assert.deepEqual(models[0], {
        id: "provider-a/model-one",
        label: "Model One",
        vendor: "Alpha",
        cost: { input: 3, output: 15 },
        latencyMs: 812,
        trend: null,
    });
    assert.equal(models[2].latencyMs, null, "a model without probe data stays null (renderer: «n/d»)");
});

test("buildModelComparison: probe OFF (empty snapshot) leaves every latency null", () => {
    const { models } = buildModelComparison(CATALOG, []);
    assert.ok(models.length > 0);
    assert.ok(models.every((row) => row.latencyMs === null));
});

test("buildModelComparison: dedupes by id (first wins) and accepts {providers} shape", () => {
    const duplicated = [
        ...CATALOG,
        { id: "provider-b", label: "Provider B", models: [{ id: "provider-a/model-one", label: "Dup", vendor: "Beta" }] },
    ];
    const wrapped = buildModelComparison({ providers: duplicated }, []);
    assert.equal(wrapped.models.length, 3, "the second occurrence of model-one must be dropped");
    assert.equal(wrapped.models[0].label, "Model One", "the first occurrence wins");
});

test("buildModelComparison: junk inputs are dropped, never NaN or a throw", () => {
    const { models } = buildModelComparison(
        [
            null,
            "junk",
            { models: "junk" },
            { models: [null, { id: "" }, { id: "ok/one", label: "", cost: { input: "3", output: Infinity } }] },
        ],
        [null, { model: "", latencyMs: 1 }, { model: "ok/one", latencyMs: -5 }, { model: "ok/one", latencyMs: "x" }, { model: "ok/one", latencyMs: 42 }],
    );
    assert.equal(models.length, 1);
    assert.equal(models[0].id, "ok/one");
    assert.equal(models[0].label, "ok/one", "an empty label falls back to the id");
    assert.deepEqual(models[0].cost, { input: null, output: null }, "non-finite prices become null");
    assert.equal(models[0].latencyMs, 42, "the only valid probe entry wins");
});

// --- 1b. Issue #961: persisted-history trend (pure merge) -----------------------

test("buildModelComparison: trend aggregates the persisted probe ring per model", () => {
    const { models } = buildModelComparison(CATALOG, [], [
        { at: "2026-01-01T00:00:00.000Z", model: "provider-a/model-one", latencyMs: 100 },
        { at: "2026-01-01T00:01:00.000Z", model: "provider-a/model-one", latencyMs: 300 },
        { at: "2026-01-01T00:02:00.000Z", model: "provider-a/model-one", latencyMs: 200 },
        { at: "2026-01-01T00:03:00.000Z", model: "provider-a/model-nope", latencyMs: 9 },
    ]);
    assert.deepEqual(models[0].trend, { samples: 3, avg: 200, min: 100, max: 300, recent: [100, 300, 200] });
    assert.equal(models[1].trend, null, "a model without persisted samples stays null (renderer: «n/d»)");
});

test("buildLatencyTrend: empty/junk history yields null, never NaN or a throw", () => {
    assert.equal(buildLatencyTrend([], "ok/one"), null);
    assert.equal(buildLatencyTrend(null, "ok/one"), null);
    assert.equal(buildLatencyTrend(undefined, "ok/one"), null);
    assert.equal(buildLatencyTrend([null, "junk", { model: "other/one", latencyMs: 5 }], "ok/one"), null);
    assert.deepEqual(
        buildLatencyTrend([null, { model: "", latencyMs: 1 }, { model: "ok/one", latencyMs: -5 }, { model: "ok/one", latencyMs: NaN }, { model: "ok/one", latencyMs: 42 }], "ok/one"),
        { samples: 1, avg: 42, min: 42, max: 42, recent: [42] },
        "invalid entries are dropped, the valid one survives",
    );
});

// --- 1c. Issue #979: sparkline tail of the persisted ring -----------------------

test("buildLatencyTrend: recent carries the newest samples, oldest-first, rounded (#979)", () => {
    const history = [
        { at: "2026-01-01T00:00:00.000Z", model: "ok/one", latencyMs: 100.4 },
        { at: "2026-01-01T00:01:00.000Z", model: "ok/one", latencyMs: 300 },
        { at: "2026-01-01T00:02:00.000Z", model: "ok/other", latencyMs: 900 },
        { at: "2026-01-01T00:03:00.000Z", model: "ok/one", latencyMs: 200.6 },
        { at: "2026-01-01T00:04:00.000Z", model: "ok/one", latencyMs: -5 },
    ];
    const trend = buildLatencyTrend(history, "ok/one");
    assert.deepEqual(trend.recent, [100, 300, 201],
        "invalid/negative samples are dropped and latencies round to integers");
    assert.equal(trend.samples, 3, "the aggregates count every valid sample, not just the spark window");
});

test("buildLatencyTrend: the spark window keeps only the newest LATENCY_TREND_SPARK_SAMPLES (#979)", () => {
    assert.equal(LATENCY_TREND_SPARK_SAMPLES, 24, "the payload stays bounded regardless of the 500-sample ring cap");
    const history = [];
    for (let i = 0; i < 60; i += 1) {
        history.push({ at: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`, model: "ok/one", latencyMs: i + 1 });
    }
    const trend = buildLatencyTrend(history, "ok/one");
    assert.equal(trend.samples, 60, "the aggregates still span the whole ring");
    assert.equal(trend.recent.length, LATENCY_TREND_SPARK_SAMPLES);
    assert.deepEqual(trend.recent[0], trend.samples - LATENCY_TREND_SPARK_SAMPLES + 1, "oldest of the window first");
    assert.equal(trend.recent[trend.recent.length - 1], 60, "the newest sample closes the window");
});

test("buildLatencyTrend: an explicit spark window overrides the default", () => {
    const history = [
        { model: "ok/one", latencyMs: 1 },
        { model: "ok/one", latencyMs: 2 },
        { model: "ok/one", latencyMs: 3 },
    ];
    assert.deepEqual(buildLatencyTrend(history, "ok/one", 2).recent, [2, 3]);
    assert.deepEqual(buildLatencyTrend(history, "ok/one", 0).recent, [1, 2, 3],
        "a non-positive window falls back to the default (full history here)");
});

// --- 2. GET /compare/models endpoint ---------------------------------------------

class MockRes extends EventEmitter {
    constructor() {
        super();
        this.statusCode = 0;
        this.headers = {};
        this.chunks = [];
    }
    writeHead(status, headers = {}) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        return this;
    }
    write(chunk) { this.chunks.push(String(chunk)); return true; }
    end(chunk) { if (chunk != null) this.chunks.push(chunk.toString("utf8")); this.emit("finish"); return this; }
    get body() { return this.chunks.join(""); }
}

class MockReq extends EventEmitter {
    constructor({ method = "GET", url = "/" } = {}) {
        super();
        this.method = method;
        this.url = url;
        this.headers = {};
        this.destroyed = false;
    }
    setTimeout() { return this; }
    destroy() { this.destroyed = true; }
}

function handlerCtx(overrides = {}) {
    return {
        entry: { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 },
        fetchCatalog: async () => CATALOG,
        reportUnexpected: () => {},
        requestTimeoutMs: 0,
        ...overrides,
    };
}

async function call(ctx, { method = "GET", url = "/compare/models", token } = {}) {
    const res = new MockRes();
    const req = new MockReq({ method, url });
    if (token !== undefined) req.headers["x-router-token"] = token;
    await createRequestHandler(handlerCtx(ctx))(req, res);
    return res;
}

test("GET /compare/models: /compare/models is in the frozen per-route budget table", () => {
    assert.equal(DEFAULT_ROUTE_RATE_LIMITS["/compare/models"], 30);
});

test("GET /compare/models without a valid token is 401 with no-store and no payload", async () => {
    for (const token of [undefined, "wrong-token"]) {
        const res = await call({}, { token });
        assert.equal(res.statusCode, 401);
        assert.equal(res.headers["Cache-Control"], "no-store");
        assert.deepEqual(JSON.parse(res.body), {
            error: "missing or invalid X-Router-Token",
            code: "invalid-router-token",
        });
        assert.ok(!res.body.includes("testtoken"), "the 401 body must not leak the token");
    }
});

test("GET /compare/models with the token: merged catalog + probe snapshot, no-store", async () => {
    resetFailoverTrailStore();
    recordLatencySnapshot([
        { model: "provider-a/model-one", latencyMs: 812 },
        { model: "provider-a/model-two", latencyMs: 1200 },
    ]);
    try {
        const res = await call({}, { token: "testtoken" });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["Cache-Control"], "no-store");
        const body = JSON.parse(res.body);
        assert.equal(body.models.length, 3);
        assert.equal(body.models[0].latencyMs, 812);
        assert.equal(body.models[1].latencyMs, 1200);
        assert.equal(body.models[2].latencyMs, null, "probe OFF per-model = null (renderer: «n/d»)");
        assert.deepEqual(body.models[2].cost, { input: null, output: null });
        assert.ok(!res.body.includes("testtoken"), "the token must never appear in the payload");
    } finally {
        resetFailoverTrailStore();
    }
});

test("GET /compare/models: probe OFF end to end leaves every latencyMs null", async () => {
    resetFailoverTrailStore();
    const res = await call({}, { token: "testtoken" });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.ok(body.models.length > 0);
    assert.ok(body.models.every((row) => row.latencyMs === null));
});

test("POST /compare/models is not a route: falls through to the 404 catch-all", async () => {
    const res = await call({}, { method: "POST", token: "testtoken" });
    assert.equal(res.statusCode, 404);
});

// --- 3. Issue #961: trend through the endpoint (injected persisted ring) ---------

test("GET /compare/models with the token: injected persisted ring feeds the trend column", async () => {
    resetFailoverTrailStore();
    try {
        const latencyHistory = {
            snapshot: () => [
                { at: "2026-01-01T00:00:00.000Z", model: "provider-a/model-one", latencyMs: 100 },
                { at: "2026-01-01T00:01:00.000Z", model: "provider-a/model-one", latencyMs: 300 },
            ],
        };
        const res = await call({ latencyHistory }, { token: "testtoken" });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["Cache-Control"], "no-store");
        const body = JSON.parse(res.body);
        assert.deepEqual(body.models[0].trend, { samples: 2, avg: 200, min: 100, max: 300, recent: [100, 300] });
        assert.equal(body.models[1].trend, null, "a model without persisted samples stays null");
        assert.equal(body.models[0].latencyMs, null, "the live probe snapshot is untouched by history");
    } finally {
        resetFailoverTrailStore();
    }
});

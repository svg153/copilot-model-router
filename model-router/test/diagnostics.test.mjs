// Issue #918: GET /diagnostics observability. Pins, in order:
//   1. the pure counter module (server/diagnostics.mjs): record/count/reset
//      and defensive snapshot building (hitRatio null before any lookup);
//   2. the #894 normalization-cache evictions counter (routing/resolution.mjs)
//      and the failover-trail store size (failover-trail-store.mjs);
//   3. the endpoint itself through createRequestHandler: token-guarded 401,
//      no-store (#107), aggregate-only 200 payload, live cache/trail numbers,
//      and the 429 tallies recorded by both transport gates (#801 GET gate,
//      #751 POST gate) — never the bucket keys.
import assert from "node:assert/strict";
import * as module from "node:module";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

// Throwaway COPILOT_HOME before importing, exactly like failover-export.test.mjs.
const home = await mkdtemp(join(tmpdir(), "model-router-918-diagnostics-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const {
    createDiagnostics,
    buildDiagnosticsSnapshot,
} = await import("../server/diagnostics.mjs");
const {
    clearNormalizationCache,
    normalizationCacheStats,
    setNormalizationCacheTtl,
    normalizeRoutingModels,
} = await import("../routing.mjs");
const {
    recordFailoverTrail,
    resetFailoverTrailStore,
    failoverTrailSize,
    FAILOVER_TRAIL_HISTORY_MAX,
} = await import("../failover-trail-store.mjs");
const {
    createRouteRateLimiter,
    createRateLimiter,
    DEFAULT_ROUTE_RATE_LIMITS,
} = await import("../server/http.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");

after(async () => { await removeTempDir(home); });

const MODELS = [{ id: "provider-a/model-one" }, { id: "provider-a/model-two" }];

// --- 1. Pure counter module ---------------------------------------------------

test("createDiagnostics: counts denials per pathname and gate, and resets", () => {
    const diag = createDiagnostics();
    assert.deepEqual(diag.counters(), { byPath: {}, routeGate: 0, postGate: 0 });
    diag.recordRateLimited("/diagnostics", "route");
    diag.recordRateLimited("/diagnostics", "route");
    diag.recordRateLimited("/routing/import", "post");
    assert.deepEqual(diag.counters(), {
        byPath: { "/diagnostics": 2, "/routing/import": 1 },
        routeGate: 2,
        postGate: 1,
    });
    diag.reset();
    assert.deepEqual(diag.counters(), { byPath: {}, routeGate: 0, postGate: 0 });
});

test("createDiagnostics: counters() hands out a copy the caller may mutate", () => {
    const diag = createDiagnostics();
    diag.recordRateLimited("/data", "route");
    const snap = diag.counters();
    snap.byPath["/data"] = 99;
    assert.equal(diag.counters().byPath["/data"], 1, "the live tally must not be mutated");
});

test("buildDiagnosticsSnapshot: hitRatio is null before the first lookup, then exact", () => {
    const idle = buildDiagnosticsSnapshot({
        rateCounters: { byPath: {}, routeGate: 0, postGate: 0 },
        normalizationStats: { hits: 0, misses: 0, evictions: 0, entries: 0, ttlMs: 5000 },
        failoverTrailStore: { entries: 0, historyMax: FAILOVER_TRAIL_HISTORY_MAX },
        now: () => "2026-01-01T00:00:00.000Z",
    });
    assert.equal(idle.generatedAt, "2026-01-01T00:00:00.000Z");
    assert.equal(idle.normalizationCache.hitRatio, null, "an idle server never reports a fake 0");

    const warm = buildDiagnosticsSnapshot({
        rateCounters: { byPath: { "/data": 3 }, routeGate: 3, postGate: 0 },
        normalizationStats: { hits: 3, misses: 1, evictions: 2, entries: 4, ttlMs: 5000 },
        failoverTrailStore: { entries: 7, historyMax: 50 },
        now: () => "2026-01-01T00:00:01.000Z",
    });
    assert.equal(warm.normalizationCache.hitRatio, 0.75);
    assert.equal(warm.normalizationCache.evictions, 2);
    assert.equal(warm.failoverTrailStore.entries, 7);

    // Defensive: junk/absent inputs zero-fill instead of throwing or NaN.
    const junk = buildDiagnosticsSnapshot({
        rateCounters: undefined,
        normalizationStats: undefined,
        failoverTrailStore: undefined,
        now: () => "now",
    });
    assert.equal(junk.normalizationCache.hitRatio, null);
    assert.deepEqual(junk.rateLimits.byPath, {});
    assert.equal(junk.failoverTrailStore.entries, 0);
});

// --- 2. Evictions counter and trail size ---------------------------------------

test("normalization cache: cap eviction increments the evictions counter", () => {
    clearNormalizationCache();
    setNormalizationCacheTtl(60_000);
    try {
        // 40 distinct routings fill past the 32-entry cap → 8 evictions.
        for (let i = 0; i < 40; i++) {
            normalizeRoutingModels({ version: 1, roles: { plan: { model: `role-${i}` } } }, MODELS);
        }
        const stats = normalizationCacheStats();
        assert.ok(stats.entries <= 32, "the cache must stay bounded");
        assert.equal(stats.evictions, 8, "40 insertions - 32 cap = 8 evictions");
        assert.equal(stats.misses, 40);
        clearNormalizationCache();
        assert.equal(normalizationCacheStats().evictions, 0, "clear resets the counter too");
    } finally {
        setNormalizationCacheTtl(5000);
    }
});

test("failoverTrailSize: tracks the bounded store size", () => {
    resetFailoverTrailStore();
    assert.equal(failoverTrailSize(), 0);
    recordFailoverTrail({ servedBy: "alt/first", fallbackUsed: true, attempts: null });
    recordFailoverTrail({ servedBy: "alt/second", fallbackUsed: false, attempts: null });
    assert.equal(failoverTrailSize(), 2);
    resetFailoverTrailStore();
    assert.equal(failoverTrailSize(), 0);
});

// --- 3. GET /diagnostics endpoint ----------------------------------------------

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
        reportUnexpected: () => {},
        requestTimeoutMs: 0,
        ...overrides,
    };
}

async function call(ctx, { method = "GET", url = "/diagnostics", token } = {}) {
    const res = new MockRes();
    const req = new MockReq({ method, url });
    if (token !== undefined) req.headers["x-router-token"] = token;
    await createRequestHandler(handlerCtx(ctx))(req, res);
    return res;
}

test("GET /diagnostics: /diagnostics is in the frozen per-route budget table", () => {
    assert.equal(DEFAULT_ROUTE_RATE_LIMITS["/diagnostics"], 30);
});

test("GET /diagnostics without a valid token is 401 with no-store and no payload", async () => {
    for (const token of [undefined, "wrong-token"]) {
        const res = await call({}, { token });
        assert.equal(res.statusCode, 401);
        assert.equal(res.headers["Cache-Control"], "no-store");
        assert.deepEqual(JSON.parse(res.body), {
            error: "missing or invalid X-Router-Token",
            code: "invalid-router-token",
        });
        assert.ok(!res.body.includes("hits"), "the 401 body must not leak any diagnostic field");
    }
});

test("GET /diagnostics with the token: aggregates only, no-store, live numbers", async () => {
    clearNormalizationCache();
    resetFailoverTrailStore();
    setNormalizationCacheTtl(60_000);
    try {
        const routing = { version: 1, roles: { plan: { model: "provider-a/model-one" } } };
        normalizeRoutingModels(routing, MODELS); // miss
        normalizeRoutingModels(routing, MODELS); // hit
        recordFailoverTrail({ servedBy: "alt/first", fallbackUsed: true, attempts: null });

        const res = await call({}, { token: "testtoken" });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["Cache-Control"], "no-store");
        const body = JSON.parse(res.body);

        assert.equal(typeof body.generatedAt, "string");
        assert.deepEqual(body.rateLimits.byPath, {}, "no 429 yet in this scenario");
        assert.deepEqual(body.normalizationCache, {
            hits: 1,
            misses: 1,
            evictions: 0,
            entries: 1,
            ttlMs: 60_000,
            hitRatio: 0.5,
        });
        assert.deepEqual(body.failoverTrailStore, { entries: 1, historyMax: FAILOVER_TRAIL_HISTORY_MAX });
        assert.ok(!res.body.includes("testtoken"), "the token must never appear in the payload");
    } finally {
        clearNormalizationCache();
        resetFailoverTrailStore();
        setNormalizationCacheTtl(5000);
    }
});

test("GET /diagnostics: the #801 route gate 429 is tallied by pathname", async () => {
    clearNormalizationCache();
    resetFailoverTrailStore();
    const diag = createDiagnostics();
    // Budget of exactly one GET on /diagnostics; second hit must be denied.
    const ctx = { diagnostics: diag, routeRateLimiter: createRouteRateLimiter({ limits: { "/diagnostics": 1 } }) };
    const first = await call(ctx, { token: "testtoken" });
    assert.equal(first.statusCode, 200);
    const second = await call(ctx, { token: "testtoken" });
    assert.equal(second.statusCode, 429);
    assert.equal(second.headers["Retry-After"] !== undefined, true);
    assert.deepEqual(diag.counters(), {
        byPath: { "/diagnostics": 1 },
        routeGate: 1,
        postGate: 0,
    });
});

test("POST gate 429 is tallied by request pathname, never by bucket key", async () => {
    const diag = createDiagnostics();
    const ctx = { diagnostics: diag, rateLimiter: createRateLimiter({ limitPerMinute: 1 }) };
    const first = await call(ctx, { method: "POST", url: "/some-unknown-post", token: "testtoken" });
    assert.equal(first.statusCode, 404, "allowed POST falls through the guards to the 404 catch-all");
    const second = await call(ctx, { method: "POST", url: "/some-unknown-post", token: "testtoken" });
    assert.equal(second.statusCode, 429);
    const counters = diag.counters();
    assert.equal(counters.postGate, 1);
    assert.equal(counters.byPath["/some-unknown-post"], 1);
    assert.ok(
        !Object.keys(counters.byPath).some((key) => key.includes("testtoken") || key.length > 64),
        "no hashed bucket key may reach the tally"
    );
});

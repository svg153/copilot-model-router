// Issue #786: append-only routing history + per-router metrics.
//
// Two layers: the pure persistence/history.mjs module (rotation, counters,
// read-only snapshots) and the server integration through
// createRequestHandler with a mocked req/res pair — the same isolation as
// server-routes.test.mjs / routers-apply-concurrency.test.mjs (real
// routing.mjs against a throwaway COPILOT_HOME, no HTTP server).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so routing.mjs resolves ARTIFACT_DIR to a temp dir.
const home = await mkdtemp(join(tmpdir(), "model-router-786-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({ version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } })
);

const { createRoutingHistory, ROUTING_HISTORY_MAX, ROUTER_METRICS_MAX_ROUTERS, ROUTER_METRIC_KINDS, resolveRouterMetricsMaxRouters } = await import("../persistence/history.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");
const routing = await import("../routing.mjs");

const stubCatalog = {
    providers: [
        {
            id: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/verify", label: "Verify", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-07T00:00:00.000Z",
};

routing.setDefaultCatalogLoader(async () => stubCatalog);

/** "review-gate" matches the verify role hint; nothing else matches. */
const REVIEW_ROUTER = {
    version: 1,
    name: "review-router",
    displayName: "Review",
    switching: "manual",
    routes: [{ name: "review-gate", models: ["custom/verify"], effort: "high" }],
};

/** Minimal fake http.ServerResponse capturing status/headers/frames. */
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
    end(chunk) { if (chunk != null) this.chunks.push(chunk.toString("utf8")); this.writableEnded = true; this.emit("finish"); return this; }
    get body() { return this.chunks.join(""); }
    get json() { try { return JSON.parse(this.body); } catch { return null; } }
}

/** Minimal fake IncomingMessage; emits its body next tick so readBody resolves. */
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

function baseCtx(overrides = {}) {
    const entry = { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 };
    return {
        entry,
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        reportUnexpected: () => {},
        notifyAfterPersist: async () => ({ applied: true, warning: "", warningCode: "" }),
        withDegraded: (diag) => ({ ...(diag ?? {}), degraded: [] }),
        broadcastRoutersDepth: async () => {},
        requestTimeoutMs: 0,
        sseMaxConnections: 4,
        sseHeartbeatMs: 20_000,
        sseRetryMs: 3_000,
        vendorDir: artifacts,
        ...overrides,
    };
}

async function invoke(ctx, reqOpts) {
    const req = new MockReq(reqOpts);
    const res = new MockRes();
    await createRequestHandler(ctx)(req, res);
    return res;
}

const post = (url, body, token = "testtoken") => ({
    method: "POST",
    url,
    headers: { "x-router-token": token },
    body: JSON.stringify(body),
});
const get = (url, token = "testtoken") => ({
    method: "GET",
    url,
    headers: token == null ? {} : { "x-router-token": token },
});

before(async () => {
    await routing.saveRouter(REVIEW_ROUTER);
});

after(async () => {
    await removeTempDir(home);
});

// ---------------------------------------------------------------------------
// Unit: persistence/history.mjs
// ---------------------------------------------------------------------------

test("la rotación por defecto acota el historial a 50 entradas conservando las más recientes", () => {
    const history = createRoutingHistory();
    assert.equal(ROUTING_HISTORY_MAX, 50);
    for (let i = 0; i < 60; i++) history.append({ event: `router-save-${i}` });
    const { history: entries } = history.snapshot();
    assert.equal(entries.length, 50, "el historial nunca crece más allá del bound");
    assert.equal(entries[0].event, "router-save-10", "las 10 más antiguas rotaron fuera");
    assert.equal(entries[49].event, "router-save-59", "la más reciente se conserva");
    assert.ok(entries.every((e) => typeof e.at === "string" && e.at.length > 0), "cada entrada lleva timestamp");
});

// Issue #821: the log and counters are pure in-memory state — a fresh
// instance (i.e. a freshly started server) begins empty; nothing is persisted
// across restarts.
test("un historial recién creado empieza vacío (estado volátil en memoria, issue #821)", () => {
    const history = createRoutingHistory();
    assert.deepEqual(history.snapshot(), {
        history: [],
        metrics: { totals: { applyOk: 0, applyFail: 0, importOk: 0, undoOk: 0 }, routers: {} },
    });
});

test("un max custom rota con su propio bound", () => {
    const history = createRoutingHistory({ max: 3 });
    for (let i = 0; i < 5; i++) history.append({ event: `e${i}` });
    assert.deepEqual(history.snapshot().history.map((e) => e.event), ["e2", "e3", "e4"]);
});

test("max inválido (0, negativo o no entero) lanza TypeError", () => {
    assert.throws(() => createRoutingHistory({ max: 0 }), TypeError);
    assert.throws(() => createRoutingHistory({ max: -2 }), TypeError);
    assert.throws(() => createRoutingHistory({ max: 1.5 }), TypeError);
});

test("los contadores acumulan por router y en totals; undoOk es solo totals", () => {
    const history = createRoutingHistory();
    history.record("applyOk", "alpha");
    history.record("applyOk", "alpha");
    history.record("applyFail", "alpha");
    history.record("importOk", "beta");
    history.record("undoOk"); // sin router: solo totals
    const { metrics } = history.snapshot();
    assert.deepEqual(metrics.totals, { applyOk: 2, applyFail: 1, importOk: 1, undoOk: 1 });
    assert.deepEqual(metrics.routers.alpha, { applyOk: 2, applyFail: 1, importOk: 0 });
    assert.deepEqual(metrics.routers.beta, { applyOk: 0, applyFail: 0, importOk: 1 });
    assert.ok(!("undoOk" in metrics.routers.alpha), "undoOk no tiene identidad de router");
    assert.deepEqual([...ROUTER_METRIC_KINDS], ["applyOk", "applyFail", "importOk", "undoOk"]);
});

test("el snapshot devuelve copias: mutarlo nunca toca el estado vivo", () => {
    const history = createRoutingHistory();
    history.append({ event: "router-save", router: "alpha" });
    history.record("applyOk", "alpha");
    const snap = history.snapshot();
    snap.history[0].event = "hacked";
    snap.metrics.totals.applyOk = 99;
    snap.metrics.routers.alpha.applyOk = 99;
    const fresh = history.snapshot();
    assert.equal(fresh.history[0].event, "router-save");
    assert.equal(fresh.metrics.totals.applyOk, 1);
    assert.equal(fresh.metrics.routers.alpha.applyOk, 1);
});

test("un kind de métrica desconocido lanza TypeError (conjunto cerrado)", () => {
    const history = createRoutingHistory();
    assert.throws(() => history.record("applyExploded", "alpha"), TypeError);
});

// Issue #798: bounded per-router map with deterministic LRU eviction.

test("el mapa perRouter está acotado a maxRouters por defecto (200) con eviction LRU determinista", () => {
    const history = createRoutingHistory({ maxRouters: 3 });
    assert.equal(ROUTER_METRICS_MAX_ROUTERS, 200);
    history.record("applyOk", "alpha");
    history.record("applyOk", "beta");
    history.record("applyOk", "gamma");
    // Touch alpha: LRU order becomes beta, gamma, alpha.
    history.record("applyOk", "alpha");
    history.record("applyOk", "delta");
    const { metrics } = history.snapshot();
    assert.deepEqual(Object.keys(metrics.routers), ["gamma", "alpha", "delta"], "beta era el LRU y fue evictado al crear delta");
    assert.ok(!("beta" in metrics.routers));
    assert.equal(metrics.routers.delta.applyOk, 1);
    // Totals keep counting even after eviction: eviction only prunes buckets.
    assert.equal(metrics.totals.applyOk, 5);
});

test("sin tocar buckets, la eviction elimina los más antiguos primero", () => {
    const history = createRoutingHistory({ maxRouters: 2 });
    history.record("importOk", "r1");
    history.record("importOk", "r2");
    history.record("importOk", "r3");
    assert.deepEqual(Object.keys(history.snapshot().metrics.routers), ["r2", "r3"]);
});

test("maxRouters inválido (0, negativo o no entero) lanza TypeError", () => {
    assert.throws(() => createRoutingHistory({ maxRouters: 0 }), TypeError);
    assert.throws(() => createRoutingHistory({ maxRouters: -1 }), TypeError);
    assert.throws(() => createRoutingHistory({ maxRouters: 2.5 }), TypeError);
});

test("forget poda el bucket del router; un nombre desconocido es no-op", () => {
    const history = createRoutingHistory();
    history.record("applyOk", "alpha");
    history.record("applyOk", "beta");
    history.forget("alpha");
    const { metrics } = history.snapshot();
    assert.ok(!("alpha" in metrics.routers));
    assert.deepEqual(metrics.routers.beta, { applyOk: 1, applyFail: 0, importOk: 0 });
    assert.equal(metrics.totals.applyOk, 2, "forget no toca totals");
    history.forget("no-existe"); // no-op, no lanza
    assert.equal(Object.keys(history.snapshot().metrics.routers).length, 1);
});

test("el snapshot sigue devolviendo copias frescas tras eviction y poda", () => {
    const history = createRoutingHistory({ maxRouters: 2 });
    history.record("applyOk", "alpha");
    history.record("applyOk", "beta");
    const snap = history.snapshot();
    history.record("applyOk", "gamma"); // evicts alpha
    history.forget("beta");
    snap.metrics.routers.alpha.applyOk = 99;
    const fresh = history.snapshot();
    assert.deepEqual(Object.keys(fresh.metrics.routers), ["gamma"], "alpha fue evictado por LRU y beta podado por forget");
    assert.equal(fresh.metrics.routers.gamma.applyOk, 1, "mutar un snapshot viejo no toca el estado vivo");
});

// ---------------------------------------------------------------------------
// Integration: GET /routers/metrics + recording through the routes
// ---------------------------------------------------------------------------

test("GET /routers/metrics sin token responde 401 con code y no-store", async () => {
    const ctx = baseCtx({ routingHistory: createRoutingHistory() });
    const res = await invoke(ctx, get("/routers/metrics", null));
    assert.equal(res.statusCode, 401);
    assert.equal(res.json.code, "invalid-router-token");
    assert.equal(res.headers["Cache-Control"], "no-store");
    const wrong = await invoke(ctx, get("/routers/metrics", "otro-token"));
    assert.equal(wrong.statusCode, 401, "un token inválido también es 401");
});

test("GET /routers/metrics con token responde 200 no-store con history y metrics vacíos", async () => {
    const ctx = baseCtx({ routingHistory: createRoutingHistory() });
    const res = await invoke(ctx, get("/routers/metrics"));
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(res.json.history, []);
    assert.deepEqual(res.json.metrics.totals, { applyOk: 0, applyFail: 0, importOk: 0, undoOk: 0 });
    assert.deepEqual(res.json.metrics.routers, {});
});

test("POST /routers/apply exitoso: historial router-apply + applyOk por router", async () => {
    const ctx = baseCtx({ routingHistory: createRoutingHistory() });
    const applied = await invoke(ctx, post("/routers/apply", { name: "review-router" }));
    assert.equal(applied.statusCode, 200);
    const res = await invoke(ctx, get("/routers/metrics"));
    assert.equal(res.json.metrics.totals.applyOk, 1);
    assert.equal(res.json.metrics.routers["review-router"].applyOk, 1);
    const entry = res.json.history.find((e) => e.event === "router-apply");
    assert.ok(entry, "el apply landed queda en el historial append-only");
    assert.equal(entry.router, "review-router");
});

test("un apply que falla cuenta applyFail del router y no toca el historial", async () => {
    const ctx = baseCtx({
        routingHistory: createRoutingHistory(),
        fetchCatalog: async () => { throw new Error("catalog exploded"); },
    });
    const failed = await invoke(ctx, post("/routers/apply", { name: "review-router" }));
    assert.equal(failed.statusCode, 500);
    const res = await invoke(ctx, get("/routers/metrics"));
    assert.equal(res.json.metrics.totals.applyFail, 1);
    assert.equal(res.json.metrics.routers["review-router"].applyFail, 1);
    assert.equal(res.json.metrics.totals.applyOk, 0);
    assert.deepEqual(res.json.history, [], "un fallo nunca cambia routing.json: nada que appendear");
});

test("POST /routers/undo cuenta undoOk en totals y appendea router-undo", async () => {
    const ctx = baseCtx({ routingHistory: createRoutingHistory() });
    // Segunda escritura sobre el mismo router: apila un snapshot deshacible.
    const reSave = await invoke(ctx, post("/routers/save", {
        ...REVIEW_ROUTER,
        routes: [{ name: "review-gate", models: ["custom/flash"], effort: "low" }],
    }));
    assert.equal(reSave.statusCode, 200);
    const undone = await invoke(ctx, post("/routers/undo", {}));
    assert.equal(undone.statusCode, 200);
    const res = await invoke(ctx, get("/routers/metrics"));
    assert.equal(res.json.metrics.totals.undoOk, 1);
    assert.ok(res.json.history.some((e) => e.event === "router-undo"));
    assert.ok(res.json.history.some((e) => e.event === "router-save" && e.router === "review-router"));
});

test("POST /routers/delete exitoso poda el bucket de métricas del router borrado", async () => {
    const ctx = baseCtx({ routingHistory: createRoutingHistory() });
    // First apply creates the per-router bucket for review-router.
    const applied = await invoke(ctx, post("/routers/apply", { name: "review-router" }));
    assert.equal(applied.statusCode, 200);
    assert.ok((await invoke(ctx, get("/routers/metrics"))).json.metrics.routers["review-router"]);
    const deleted = await invoke(ctx, post("/routers/delete", { name: "review-router" }));
    assert.equal(deleted.statusCode, 200);
    const res = await invoke(ctx, get("/routers/metrics"));
    assert.ok(!("review-router" in res.json.metrics.routers), "el bucket del router borrado se poda");
    assert.ok(res.json.history.some((e) => e.event === "router-delete" && e.router === "review-router"));
    assert.ok(res.json.metrics.totals.applyOk >= 1, "totals sobreviven a la poda");
});

test("POST /routing exitoso appendea routing-save al historial", async () => {
    const ctx = baseCtx({ routingHistory: createRoutingHistory() });
    const saved = await invoke(ctx, post("/routing", { roles: { execute: { model: "custom/flash", effort: "low" } } }));
    assert.equal(saved.statusCode, 200);
    const res = await invoke(ctx, get("/routers/metrics"));
    assert.ok(res.json.history.some((e) => e.event === "routing-save"));
});

// ---------------------------------------------------------------------------
// Issue #814: ROUTER_METRICS_MAX_ROUTERS env override (resolveRouterMetricsMaxRouters).
// ---------------------------------------------------------------------------

test("ROUTER_METRICS_MAX_ROUTERS override acota el mapa perRouter", () => {
    const saved = process.env.ROUTER_METRICS_MAX_ROUTERS;
    try {
        process.env.ROUTER_METRICS_MAX_ROUTERS = "2";
        assert.equal(resolveRouterMetricsMaxRouters(), 2);
        const history = createRoutingHistory();
        history.record("applyOk", "r1");
        history.record("applyOk", "r2");
        history.record("applyOk", "r3");
        const routers = history.snapshot().metrics.routers;
        assert.equal(Object.keys(routers).length, 2, "el cap del env se aplica");
        assert.ok(!("r1" in routers), "el bucket LRU más antiguo fue expulsado");
    } finally {
        if (saved === undefined) delete process.env.ROUTER_METRICS_MAX_ROUTERS;
        else process.env.ROUTER_METRICS_MAX_ROUTERS = saved;
    }
});

test("ROUTER_METRICS_MAX_ROUTERS inválido vuelve al default con un warning", () => {
    const saved = process.env.ROUTER_METRICS_MAX_ROUTERS;
    const originalWarn = console.warn;
    try {
        for (const bad of ["abc", "0", "-3"]) {
            process.env.ROUTER_METRICS_MAX_ROUTERS = bad;
            const warnings = [];
            console.warn = (...args) => warnings.push(args.join(" "));
            try {
                assert.equal(resolveRouterMetricsMaxRouters(), ROUTER_METRICS_MAX_ROUTERS, `fallback para "${bad}"`);
                assert.ok(warnings.length >= 1, `warning emitido para "${bad}"`);
            } finally {
                console.warn = originalWarn;
            }
        }
    } finally {
        if (saved === undefined) delete process.env.ROUTER_METRICS_MAX_ROUTERS;
        else process.env.ROUTER_METRICS_MAX_ROUTERS = saved;
    }
});

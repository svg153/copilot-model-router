// Issue #915: GET /routers/history + POST /routers/history/restore.
//
// Server integration through createRequestHandler with a mocked req/res pair —
// the same isolation as routing-history-metrics.test.mjs (real routing.mjs
// against a throwaway COPILOT_HOME, no HTTP server). A single shared
// in-memory history store is injected so entries recorded by one request are
// visible to the next.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so routing.mjs resolves ARTIFACT_DIR to a temp dir.
const home = await mkdtemp(join(tmpdir(), "model-router-915-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({ version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } })
);

const { createRoutingHistory } = await import("../persistence/history.mjs");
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
function reviewRouter(models) {
    return {
        version: 1,
        name: "review-router",
        displayName: "Review",
        switching: "manual",
        routes: [{ name: "review-gate", models, effort: "high" }],
    };
}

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

// One shared handler + history store for the whole file: entries recorded by
// one request must be visible to the next (createRequestHandler builds a
// private store when ctx.routingHistory is omitted).
const routingHistory = createRoutingHistory();
const entry = { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 };
const handler = createRequestHandler({
    entry,
    fetchCatalog: async () => stubCatalog,
    fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
    reportUnexpected: () => {},
    notifyAfterPersist: async () => ({ applied: true, warning: "", warningCode: "" }),
    withDegraded: (diag) => ({ ...(diag ?? {}), degraded: [] }),
    broadcastRoutersDepth: async () => {},
    routingHistory,
    requestTimeoutMs: 0,
    sseMaxConnections: 4,
    sseHeartbeatMs: 20_000,
    sseRetryMs: 3_000,
    vendorDir: artifacts,
});

async function invoke(reqOpts) {
    const req = new MockReq(reqOpts);
    const res = new MockRes();
    await handler(req, res);
    return res;
}

const get = (url, token = "testtoken") => ({
    method: "GET",
    url,
    headers: token == null ? {} : { "x-router-token": token },
});
const post = (url, body, token = "testtoken") => ({
    method: "POST",
    url,
    headers: { "x-router-token": token },
    body: JSON.stringify(body),
});

before(async () => {
    await routing.saveRouter(reviewRouter(["custom/verify"]));
});

after(async () => {
    await removeTempDir(home);
});

// ---------------------------------------------------------------------------
// GET /routers/history
// ---------------------------------------------------------------------------

test("GET /routers/history sin token (o con token inválido) es 401 (issue #915)", async () => {
    for (const token of [null, "wrong-token"]) {
        const res = await invoke(get("/routers/history", token));
        assert.equal(res.statusCode, 401);
        assert.equal(res.json.code, "invalid-router-token");
        assert.equal(res.headers["Cache-Control"], "no-store");
    }
});

test("GET /routers/history lista las entradas persistidas más recientes primero", async () => {
    // Los guardados vía HTTP appendean al historial (la ruta registra la
    // escritura); un cambio sobre una carpeta no vacía además apila snapshot.
    const first = await invoke(post("/routers/save", reviewRouter(["custom/plan"])));
    assert.equal(first.statusCode, 200);
    const second = await invoke(post("/routers/save", reviewRouter(["custom/verify"])));
    assert.equal(second.statusCode, 200);
    const res = await invoke(get("/routers/history"));
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const payload = res.json;
    assert.equal(payload.entries.length, 2);
    assert.deepEqual(payload.entries.map((e) => e.event), ["router-save", "router-save"]);
    assert.ok(payload.entries.every((e) => typeof e.at === "string" && e.at.length > 0), "cada entrada lleva timestamp");
    assert.ok(payload.entries.every((e) => e.router === "review-router"), "cada entrada nombra su router");
    assert.equal(payload.undos, 2, "cada guardado sobre carpeta no vacía apila un snapshot");
    assert.equal(typeof payload.revision, "string");
    assert.ok(payload.persistence && typeof payload.persistence === "object", "el bloque de persistencia viaja con la respuesta");
});

test("GET /routers/history cura ?limit y rechaza límites inválidos con 400", async () => {
    const limited = await invoke(get("/routers/history?limit=1"));
    assert.equal(limited.statusCode, 200);
    assert.equal(limited.json.entries.length, 1, "limit=1 devuelve solo la entrada más reciente");
    assert.equal(limited.json.limit, 1);

    const clamped = await invoke(get("/routers/history?limit=500"));
    assert.equal(clamped.statusCode, 200);
    assert.equal(clamped.json.limit, 200, "limit se clampa al bound máximo");

    for (const bad of ["abc", "0", "-3", "1.5", ""]) {
        const res = await invoke(get(`/routers/history?limit=${encodeURIComponent(bad)}`));
        if (bad === "") {
            // vacío = ausente → default, nunca error
            assert.equal(res.statusCode, 200);
            continue;
        }
        assert.equal(res.statusCode, 400, `limit=${bad} debe ser 400`);
        assert.equal(res.json.code, "routers-history-bad-limit");
    }
});

// ---------------------------------------------------------------------------
// POST /routers/history/restore
// ---------------------------------------------------------------------------

test("POST /routers/history/restore sin snapshot previo es un 400 curado", async () => {
    // Vaciamos la pila con undos hasta partir de un estado conocido (tras el
    // test anterior hay 2 niveles).
    for (let i = 0; i < 2; i += 1) {
        const undo = await invoke(post("/routers/undo", {}));
        assert.equal(undo.statusCode, 200);
    }
    const res = await invoke(post("/routers/history/restore", {}));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "no-undo-snapshot");
});

test("POST /routers/history/restore revuelve la pila y registra router-restore", async () => {
    // Nuevo cambio vía HTTP → snapshot apilado + entrada router-save.
    const saved = await invoke(post("/routers/save", reviewRouter(["custom/plan"])));
    assert.equal(saved.statusCode, 200);
    const restored = await invoke(post("/routers/history/restore", {}));
    assert.equal(restored.statusCode, 200);
    const payload = restored.json;
    assert.ok(Array.isArray(payload.routers) && payload.routers.length === 1);
    assert.equal(payload.routers[0].routes[0].models[0], "custom/verify", "los routers vuelven al estado previo al último cambio");
    assert.equal(typeof payload.revision, "string");
    assert.equal(payload.undos, 0, "el nivel restaurado se retira");

    const listed = await invoke(get("/routers/history?limit=5"));
    assert.equal(listed.statusCode, 200);
    const events = listed.json.entries.map((e) => e.event);
    assert.equal(events[0], "router-restore", "la restauración queda registrada como entrada propia");
    assert.ok(events.includes("router-save"));
    const metrics = routingHistory.snapshot().metrics;
    assert.ok(metrics.totals.undoOk >= 1, "restore cuenta como undoOk (mismo contador que /routers/undo)");
});

test("POST /routers/history/restore con baseRevision rancio es un 412 con manifiesto", async () => {
    await invoke(post("/routers/save", reviewRouter(["custom/plan"])));
    const current = await invoke(get("/routers"));
    assert.equal(current.statusCode, 200);
    const staleRevision = "stale-revision-000";
    assert.notEqual(staleRevision, current.json.revision);

    const res = await invoke(post("/routers/history/restore", { baseRevision: staleRevision }));
    assert.equal(res.statusCode, 412);
    assert.equal(res.json.code, "revision-conflict");
    assert.equal(res.json.conflict, true);
    assert.equal(res.json.revision, current.json.revision, "el manifiesto viaja la revisión actual");
    assert.ok(Array.isArray(res.json.routers) && res.json.routers.length === 1);

    // Nada se escribió: la pila sigue intacta.
    const listed = await invoke(get("/routers/history?limit=1"));
    assert.equal(listed.json.entries[0].event, "router-save", "un restore rechazado no añade entradas al historial");
    const undoDepth = await invoke(get("/routers"));
    assert.equal(undoDepth.json.undos, 1);
});

test("POST /routers/history/restore con baseRevision vigente restaura", async () => {
    const current = await invoke(get("/routers"));
    const res = await invoke(post("/routers/history/restore", { baseRevision: current.json.revision }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.routers[0].routes[0].models[0], "custom/verify");
    assert.equal(res.json.undos, 0);
});

// Issue #637 regression: POST /routers/apply wrote routing.json without the
// cross-process lock that POST /routing holds (#523), so an apply racing a
// save re-read the pre-save state and clobbered the winner's write — a silent
// lost update on routing.json. The handler now runs the read-modify-write
// inside withRoutingLock: saveRouting re-reads the file once the lock is held
// and merges the patch on top, so both writes always land. Apply's contract is
// unchanged: it applies the patch and never answers 412 for conflicts.
//
// Same isolation as server-routes.test.mjs: createRequestHandler with a mocked
// req/res pair, real routing.mjs against a throwaway COPILOT_HOME, no HTTP
// server. The two racing requests share the process and the lock file, exactly
// like two canvas instances sharing the artifacts directory.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so routing.mjs resolves ARTIFACT_DIR to a temp dir.
const home = await mkdtemp(join(tmpdir(), "model-router-637-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
await writeFile(
    routingFile,
    JSON.stringify({ version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } })
);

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

// saveRouting validates and normalises pins against the detected catalog, so
// the stub loader must know every model the racing writers use.
routing.setDefaultCatalogLoader(async () => stubCatalog);

/** "review-gate" matches the verify role hint; nothing else matches. */
const REVIEW_ROUTER = {
    version: 1,
    name: "review-router",
    displayName: "Review",
    switching: "manual",
    routes: [{ name: "review-gate", models: ["custom/verify"], effort: "high" }],
};

/** "quick-docs" matches the execute role hint ("quick"/"doc"); nothing else. */
const QUICK_ROUTER = {
    version: 1,
    name: "quick-router",
    displayName: "Quick",
    switching: "manual",
    routes: [{ name: "quick-docs", models: ["custom/flash"], effort: "low" }],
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

function baseCtx() {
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
    };
}

async function invoke(ctx, reqOpts) {
    const req = new MockReq(reqOpts);
    const res = new MockRes();
    await createRequestHandler(ctx)(req, res);
    return res;
}

const post = (url, body) => ({
    method: "POST",
    url,
    headers: { "x-router-token": "testtoken" },
    body: JSON.stringify(body),
});

before(async () => {
    await routing.saveRouter(REVIEW_ROUTER);
    await routing.saveRouter(QUICK_ROUTER);
});

after(async () => {
    await removeTempDir(home);
});

const readDisk = async () => JSON.parse(await readFile(routingFile, "utf8"));

test("apply y POST /routing simultáneos: ambas escrituras aterrizan, ninguna se pierde", async () => {
    const ctx = baseCtx();
    // Pre-fix repro: apply llamaba a saveRouting sin lock, así que su
    // read-modify-write podía interleaven con el guardado serializado y la
    // escritura del perdedor desaparecía en silencio. Con el lock (#637) los
    // dos writers se serializan y el merge de cada uno parte del estado ya
    // escrito por el otro.
    const [applyRes, routingRes] = await Promise.all([
        invoke(ctx, post("/routers/apply", { name: "review-router" })),
        invoke(ctx, post("/routing", { roles: { execute: { model: "custom/flash", effort: "low" } } })),
    ]);
    assert.equal(applyRes.statusCode, 200, "apply aplica el patch; nunca responde 412 por conflicto");
    assert.equal(routingRes.statusCode, 200);
    const disk = await readDisk();
    assert.equal(disk.roles.verify?.model, "custom/verify", "el pin del router aplicado sobrevive");
    assert.equal(disk.roles.verify?.effort, "high", "el effort del router aplicado sobrevive");
    assert.equal(disk.activeRouter?.name, "review-router", "la instantánea del router aplicado sobrevive");
    assert.equal(disk.roles.execute?.model, "custom/flash", "el pin del POST /routing concurrente sobrevive");
    // El estado devuelto por apply coincide con lo que landed en disco para sus
    // campos (last-write-wins dentro del lock, sin escritura fantasma).
    assert.equal(applyRes.json.routing?.activeRouter?.name, "review-router");
});

test("dos applies simultáneos de routers distintos: serializados, ambos pins aterrizan", async () => {
    const ctx = baseCtx();
    const [a, b] = await Promise.all([
        invoke(ctx, post("/routers/apply", { name: "review-router" })),
        invoke(ctx, post("/routers/apply", { name: "quick-router" })),
    ]);
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200, "el segundo apply espera el lock; no se pierde ni falla en silencio");
    const disk = await readDisk();
    assert.equal(disk.roles.verify?.model, "custom/verify", "el pin del primer apply sobrevive");
    assert.equal(disk.roles.execute?.model, "custom/flash", "el pin del segundo apply sobrevive");
    assert.ok(
        ["review-router", "quick-router"].includes(disk.activeRouter?.name),
        "la instantánea activa es la del último apply serializado"
    );
});

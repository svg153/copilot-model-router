// Issue #891: offline JSON export of the failover trail / histórico. Pins the
// pure builder (server/failover-export.mjs) end to end:
//   1. empty export (no decision recorded) → null lastTrail, empty trails/history;
//   2. export with data → sanitized trails + persisted routing history, and no
//      provider error text ever leaks (sanitization lives in failover-trail.mjs
//      and the history store — the export must not undo it);
//   3. caps → the trail history rotates at FAILOVER_TRAIL_HISTORY_MAX, `limit`
//      rejects junk with a curated ClientError and clamps at the max, and the
//      serialized payload stays under the byte cap (oldest trails dropped, or a
//      curated `failover-export-too-large`);
//   4. the GET /failover/export endpoint → token-guarded (401), no-store
//      (#107), and 400 with a stable code for a bad limit.
import assert from "node:assert/strict";
import * as module from "node:module";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

// Throwaway COPILOT_HOME before importing: the request handler resolves its
// artifact dirs from it, exactly like failover-trail-wiring.test.mjs (#889).
const home = await mkdtemp(join(tmpdir(), "model-router-891-export-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const {
    recordFailoverTrail,
    failoverTrailHistory,
    resetFailoverTrailStore,
    FAILOVER_TRAIL_HISTORY_MAX,
} = await import("../failover-trail-store.mjs");
const {
    buildFailoverExport,
    FAILOVER_EXPORT_DEFAULT_LIMIT,
    FAILOVER_EXPORT_MAX_LIMIT,
} = await import("../server/failover-export.mjs");
const { createRoutingHistory } = await import("../persistence/history.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");

after(async () => { await removeTempDir(home); });

const FIXED_NOW = "2026-01-01T00:00:00.000Z";
const fixedNow = () => FIXED_NOW;

function isClientError(code) {
    return (err) => err.name === "ClientError" && err.code === code;
}

// --- 1. Empty export ---------------------------------------------------------

test("empty export: no decision recorded → null lastTrail, empty trails and history", () => {
    resetFailoverTrailStore();
    const payload = buildFailoverExport({ now: fixedNow });
    assert.deepEqual(payload, {
        exportedAt: FIXED_NOW,
        lastTrail: null,
        trails: [],
        latencies: [],
        history: [],
        limit: FAILOVER_EXPORT_DEFAULT_LIMIT,
    });
});

// --- 2. Export with data ------------------------------------------------------

test("export with data keeps sanitized trails and routing history, never provider text", () => {
    resetFailoverTrailStore();
    recordFailoverTrail({
        servedBy: "alt/first",
        fallbackUsed: true,
        attempts: [
            { model: "pin/primary", outcome: "failed", error: "503 secret provider text" },
            { model: "alt/first", outcome: "ok" },
        ],
    });
    const routing = createRoutingHistory();
    routing.append({ event: "apply", router: "lane-1" });
    const payload = buildFailoverExport({ routingHistory: routing, now: fixedNow });

    assert.equal(payload.exportedAt, FIXED_NOW);
    assert.deepEqual(payload.lastTrail, {
        servedBy: "alt/first",
        fallbackUsed: true,
        attempts: [
            { model: "pin/primary", outcome: "failed" },
            { model: "alt/first", outcome: "ok" },
        ],
    });
    assert.equal(payload.trails.length, 1);
    assert.deepEqual(payload.trails[0].trail, payload.lastTrail);
    assert.equal(typeof payload.trails[0].at, "string");
    assert.deepEqual(payload.history, routing.snapshot().history);
    assert.equal(payload.history[0].event, "apply");
    assert.equal(payload.history[0].router, "lane-1");
    const text = JSON.stringify(payload);
    assert.ok(!text.includes("secret provider text"), "provider error text must never leave in the export");
    assert.ok(!text.includes("503"), "raw provider status text must never leave in the export");
});

// --- 3. Caps -----------------------------------------------------------------

test("trail history rotates at FAILOVER_TRAIL_HISTORY_MAX and the export serves its tail", () => {
    resetFailoverTrailStore();
    for (let i = 0; i < FAILOVER_TRAIL_HISTORY_MAX + 10; i += 1) {
        recordFailoverTrail({ servedBy: `m${i}`, fallbackUsed: false, attempts: null });
    }
    const hist = failoverTrailHistory();
    assert.equal(hist.length, FAILOVER_TRAIL_HISTORY_MAX);
    assert.equal(hist[hist.length - 1].trail.servedBy, `m${FAILOVER_TRAIL_HISTORY_MAX + 9}`);
    const payload = buildFailoverExport();
    assert.equal(payload.trails.length, FAILOVER_TRAIL_HISTORY_MAX);
    assert.equal(payload.lastTrail.servedBy, `m${FAILOVER_TRAIL_HISTORY_MAX + 9}`);
});

test("limit parameter rejects junk with a curated ClientError", () => {
    resetFailoverTrailStore();
    for (const bad of ["abc", "0", "-3", "1.5", "   ", "2x", "NaN"]) {
        assert.throws(() => buildFailoverExport({ limit: bad }), isClientError("failover-export-bad-limit"),
            `limit=${JSON.stringify(bad)} must be rejected`);
    }
    assert.throws(() => buildFailoverExport({ limit: 0 }), isClientError("failover-export-bad-limit"));
});

test("limit parameter clamps at FAILOVER_EXPORT_MAX_LIMIT", () => {
    resetFailoverTrailStore();
    for (let i = 0; i < 5; i += 1) recordFailoverTrail({ servedBy: `m${i}`, fallbackUsed: false, attempts: null });
    const payload = buildFailoverExport({ limit: 10_000 });
    assert.equal(payload.limit, FAILOVER_EXPORT_MAX_LIMIT);
    const small = buildFailoverExport({ limit: "2" });
    assert.equal(small.limit, 2);
    assert.equal(small.trails.length, 2);
    assert.equal(small.trails[1].trail.servedBy, "m4", "the limit keeps the most recent entries");
});

test("size cap drops the oldest trail entries until the payload fits", () => {
    resetFailoverTrailStore();
    const big = "x".repeat(400);
    for (let i = 0; i < 10; i += 1) {
        recordFailoverTrail({ servedBy: `${big}${i}`, fallbackUsed: false, attempts: [{ model: `${big}${i}`, outcome: "ok" }] });
    }
    const full = buildFailoverExport();
    assert.equal(full.trails.length, 10);
    const trimmed = buildFailoverExport({ maxBytes: 4000 });
    assert.ok(trimmed.trails.length > 0 && trimmed.trails.length < 10, "oldest entries must be dropped");
    assert.ok(Buffer.byteLength(JSON.stringify(trimmed), "utf8") <= 4000);
    assert.deepEqual(trimmed.trails, full.trails.slice(full.trails.length - trimmed.trails.length),
        "the surviving entries are always the most recent ones");
});

test("payload that cannot fit under the cap is a curated ClientError", () => {
    resetFailoverTrailStore();
    recordFailoverTrail({ servedBy: "x".repeat(500), fallbackUsed: false, attempts: null });
    assert.throws(() => buildFailoverExport({ maxBytes: 64 }), isClientError("failover-export-too-large"));
});

// --- 4. GET /failover/export endpoint -----------------------------------------

const stubCatalog = { providers: [{ id: "custom", models: [{ id: "custom/plan" }] }] };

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

function handlerCtx(routingHistory) {
    return {
        entry: { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 },
        ...(routingHistory ? { routingHistory } : {}),
        fetchCatalog: async () => stubCatalog,
        reportUnexpected: () => {},
        withDegraded: (diag) => ({ ...(diag ?? {}), degraded: [] }),
        requestTimeoutMs: 0,
        sseMaxConnections: 4,
        sseHeartbeatMs: 20_000,
        sseRetryMs: 3_000,
        vendorDir: artifacts,
        renderHtml: async () => "<html><body>ok</body></html>",
        computeInlineHashes: async () => ({ scriptHashes: ["'sha256-abc'"], styleHashes: ["'sha256-def'"] }),
    };
}

async function getExport(url, token, routingHistory) {
    const res = new MockRes();
    const req = new MockReq({ url });
    if (token !== undefined) req.headers["x-router-token"] = token;
    await createRequestHandler(handlerCtx(routingHistory))(req, res);
    return res;
}

test("GET /failover/export without a valid token is 401 and leaks no payload", async () => {
    resetFailoverTrailStore();
    recordFailoverTrail({ servedBy: "alt/first", fallbackUsed: true, attempts: null });
    for (const token of [undefined, "wrong-token"]) {
        const res = await getExport("/failover/export", token);
        assert.equal(res.statusCode, 401);
        assert.equal(res.headers["Cache-Control"], "no-store");
        const body = JSON.parse(res.body);
        assert.deepEqual(body, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
        assert.ok(!res.body.includes("alt/first"), "the 401 body must not leak trail data");
    }
});

test("GET /failover/export with the token serves the sanitized payload with no-store", async () => {
    resetFailoverTrailStore();
    const routing = createRoutingHistory();
    routing.append({ event: "apply", router: "lane-1" });
    recordFailoverTrail({ servedBy: "alt/first", fallbackUsed: true, attempts: [{ model: "alt/first", outcome: "ok" }] });
    const res = await getExport("/failover/export", "testtoken", routing);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const body = JSON.parse(res.body);
    assert.equal(body.exportedAt.length > 0, true);
    assert.equal(body.lastTrail.servedBy, "alt/first");
    assert.equal(body.trails.length, 1);
    assert.deepEqual(body.history, routing.snapshot().history);
    assert.ok(!res.body.includes("error"), "the export payload carries no error field at all");
});

test("GET /failover/export with a bad limit is a curated 400", async () => {
    resetFailoverTrailStore();
    const res = await getExport("/failover/export?limit=abc", "testtoken");
    assert.equal(res.statusCode, 400);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const body = JSON.parse(res.body);
    assert.deepEqual(Object.keys(body).sort(), ["code", "error"]);
    assert.equal(body.code, "failover-export-bad-limit");
    const ok = await getExport("/failover/export?limit=2", "testtoken");
    assert.equal(ok.statusCode, 200);
    assert.equal(JSON.parse(ok.body).limit, 2);
});

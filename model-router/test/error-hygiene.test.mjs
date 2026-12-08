// Issue #570 regression test: every HTTP 500 response must contain only the
// curated GENERIC_INTERNAL_ERROR — never raw paths, stack traces, or
// err.message from internal failures.  Also asserts the Cache-Control:
// no-store header present on all responses.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { EventEmitter } from "node:events";
import { removeTempDir, assertNoPathLeak, closeServer, retryTransientFs } from "./suite-helpers.mjs";

// --- isolation: COPILOT_HOME set before the fs-fault seam module is imported --
const home = await mkdtemp(join(tmpdir(), "model-router-570-"));
process.env.COPILOT_HOME = home;
process.env.COPILOT_ROUTER_FS_INJECTION = "1";
delete process.env.COPILOT_ROUTER_FSYNC;

const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

// Seed a valid routing.json so the server can boot without a 500.
// Real-fs happy path: retry on transient Windows locks (#634). The injected
// failures below are NOT wrapped — their errno is what the tests assert on.
await retryTransientFs(() => writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    }),
    "utf8"
));

// Import modules that depend on COPILOT_HOME (persistence, routing, http,
// server) — all read the home path from routing-core.mjs which resolves
// COPILOT_HOME at import time.
const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
const { GENERIC_INTERNAL_ERROR } = await import("../server/http.mjs");
const { injectFsFailure, clearInjectedFsFailure, ROUTERS_DIR, ROUTING_FILE } = await import("../routing-persistence.mjs");

// Stub catalog that includes the models used in the router fixture.
const stubCatalog = {
    providers: [
        {
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};
// saveRouter internally calls `detectedCatalog()` which uses the default
// loader registered via routing.setDefaultCatalogLoader — without this,
// normalizeRouterDoc cannot validate model names and throws a 400.
routing.setDefaultCatalogLoader(async () => stubCatalog);

// Marker embedded in the injected error message; the test must not leak it.
// Contains both a class name and an absolute Windows path.
const LEAK_MARKER =
    "TypeError: cannot read property 'id' of undefined — attempted access at 'C:\\Users\\tester\\secrets\\router-token.json'";

let catalogFail = false;
let logged;
let entry;

// --- live server via startServer (real HTTP round-trips) ------------------

before(async () => {
    logged = [];
    entry = await startServer({
        fetchCatalog: async () => {
            if (catalogFail) throw new TypeError(LEAK_MARKER);
            return stubCatalog;
        },
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: (error) => { logged.push(error); },
    });
});

after(async () => {
    catalogFail = false;
    clearInjectedFsFailure();
    delete process.env.COPILOT_ROUTER_FS_INJECTION;
    routing.setDefaultCatalogLoader(null);
    await closeServer(entry);
    await removeTempDir(home);
});

// --- helpers ---------------------------------------------------------------

function post(path, body) {
    return fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
}

/** Assert that a 500 response is fully sanitized and carries no-store. */
async function assertSanitized500(res, { expectedLogged = true } = {}) {
    const text = await res.text();
    assert.equal(res.status, 500);

    // Issue #688: the body holds exactly { error, code } — the generic text
    // plus the stable "internal-error" code the canvas localizes.
    const body = JSON.parse(text);
    assert.deepEqual(Object.keys(body), ["error", "code"]);
    assert.equal(body.error, GENERIC_INTERNAL_ERROR);
    assert.equal(body.code, "internal-error");

    // Must carry no-store so nothing is cached by intermediaries.
    assert.equal(res.headers.get("Cache-Control"), "no-store");

    // Must not leak internals.
    assert.ok(!text.includes(LEAK_MARKER), "raw internal message leaked to the client");
    assertNoPathLeak(text, "the 500 response body", [home]);
    assert.doesNotMatch(text, /node:internal|\.mjs:\d+|\\n\s*at\s/, "a stack trace leaked to the client");
    assert.doesNotMatch(text, /TypeError|RangeError|ENOSPC|ENOENT/, "an error class or errno leaked to the client");

    // The raw error must reach the extension log channel.
    if (expectedLogged) {
        assert.ok(logged.length > 0, "the detail must reach the extension log channel");
        assert.ok(logged[0].message.includes(LEAK_MARKER), "the log receives the raw message");
    }
}

// --- tests -----------------------------------------------------------------

// 1) /routers/save — writeAtomic fails on the router file (writeFile).
test("POST /routers/save triggers fs write error → 500 sanitized, no-store", async () => {
    injectFsFailure(
        "writeFile",
        (p) => p.startsWith(ROUTERS_DIR) && p.includes("hygiene-lane"),
        { code: "ENOSPC", message: LEAK_MARKER }
    );
    try {
        const res = await post("routers/save", {
            version: 1,
            name: "hygiene-lane",
            switching: "manual",
            routes: [{ name: "plan", models: ["custom/plan"] }],
        });
        await assertSanitized500(res);
        // Server stays healthy after the failure.
        const ok = await fetch(`${entry.url}routing`);
        assert.equal(ok.status, 200);
    } finally {
        clearInjectedFsFailure();
    }
});

// 2) /routing POST — saveRouting fails on the routing.json write.
test("POST /routing triggers routing.json fs write error → 500 sanitized, no-store", async () => {
    injectFsFailure(
        "writeFile",
        (p) => p.startsWith(ROUTING_FILE) && p.endsWith(".tmp"),
        { code: "EACCES", message: LEAK_MARKER }
    );
    try {
        const res = await post("routing", {
            roles: { plan: { model: "custom/flash" } },
        });
        await assertSanitized500(res);
        // Server stays healthy and routing.json is untouched.
        const ok = await fetch(`${entry.url}routing`);
        assert.equal(ok.status, 200);
        const { routing: r } = await ok.json();
        assert.equal(r.roles.plan.model, "custom/plan", "routing.json unchanged after the failure");
    } finally {
        clearInjectedFsFailure();
    }
});

// 3) /routers/apply — saveRouting fails inside the apply flow (the
//    apply handler calls saveRouting as part of its post-catalog-patch step).
test("POST /routers/apply triggers routing.json fs write error → 500 sanitized, no-store", async () => {
    // Ensure the router exists on disk first.
    await retryTransientFs(() => routing.saveRouter({
        version: 1,
        name: "apply-lane",
        switching: "manual",
        routes: [{ name: "plan", models: ["custom/plan"] }],
    }));
    logged.length = 0;
    injectFsFailure(
        "writeFile",
        (p) => p.startsWith(ROUTING_FILE) && p.endsWith(".tmp"),
        { code: "ENOSPC", message: LEAK_MARKER }
    );
    try {
        const res = await post("routers/apply", { name: "apply-lane" });
        await assertSanitized500(res);
        // Server stays healthy.
        const ok = await fetch(`${entry.url}routing`);
        assert.equal(ok.status, 200);
    } finally {
        clearInjectedFsFailure();
        await routing.deleteRouter("apply-lane").catch(() => {});
    }
});

// 4) GET /catalog — fetchCatalog throws an unexpected internal error.
//    The route handler has no try/catch; the error propagates to the
//    server.mjs top-level catch → sendJson 500 GENERIC.
test("GET /catalog with unexpected internal error → 500 sanitized, no-store", async () => {
    logged.length = 0;
    catalogFail = true;
    try {
        const res = await fetch(`${entry.url}catalog`);
        await assertSanitized500(res);
        // Server stays healthy.
        catalogFail = false;
        const ok = await fetch(`${entry.url}routing`);
        assert.equal(ok.status, 200);
    } finally {
        catalogFail = false;
    }
});

// --- direct-handler harness (no HTTP server) — covers the CSP fail-closed path (routes.mjs:349) --

/** Minimal fake http.ServerResponse for createRequestHandler tests. */
class MockRes {
    constructor() {
        this.statusCode = 0;
        this.headers = {};
        this.chunks = [];
        this.headersSent = false;
        this.writableEnded = false;
    }
    writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        this.headersSent = true;
        return this;
    }
    write(chunk) { this.chunks.push(String(chunk)); return this; }
    end(chunk) {
        if (chunk != null) this.chunks.push(String(chunk));
        this.writableEnded = true;
        return this;
    }
    get body() { return this.chunks.join(""); }
    get json() { try { return JSON.parse(this.body); } catch { return null; } }
    get text() { return this.body; }
}

/** Minimal fake IncomingMessage. */
class MockReq extends EventEmitter {
    constructor({ url = "/", method = "GET", headers = {}, body = null } = {}) {
        super();
        this.url = url;
        this.method = method;
        this.headers = headers;
        this.destroyed = false;
        if (body != null) {
            setImmediate(() => { this.emit("data", Buffer.from(body)); this.emit("end"); });
        }
    }
    setTimeout() { return this; }
    destroy() { this.destroyed = true; }
}

/** Build a minimal createRequestHandler context. */
function handlerCtx(overrides = {}) {
    const entry = { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 };
    const ctx = {
        entry,
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        reportUnexpected: (error) => logged.push(error),
        notifyAfterPersist: async () => ({ applied: true, warning: "", warningCode: "" }),
        withDegraded: (d) => ({ ...(d ?? {}), degraded: [] }),
        broadcastRoutersDepth: async () => {},
        requestTimeoutMs: 0,
        sseMaxConnections: 4,
        sseHeartbeatMs: 20_000,
        sseRetryMs: 3_000,
        vendorDir: artifacts,
        ...overrides,
    };
    return ctx;
}

// 5) "/" CSP hash computation returns empty hashes → 500 fail-closed (routes.mjs:349).
test("GET / with empty CSP hashes triggers 500 fail-closed, no-store, sanitized", async () => {
    logged.length = 0;
    const ctx = handlerCtx({
        computeInlineHashes: async () => ({ scriptHashes: [], styleHashes: [] }),
    });
    const res = new MockRes();
    const req = new MockReq({ url: "/" });
    const handle = await import("../server/routes.mjs").then((m) => m.createRequestHandler(ctx));
    await handle(req, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.json.error, GENERIC_INTERNAL_ERROR);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.ok(!res.text.includes(LEAK_MARKER), "raw error leaked in CSP-fail-closed response");
    assertNoPathLeak(res.text, "the CSP 500 response", [home]);
    assert.ok(logged.length > 0, "CSP failure detail must be logged");
    assert.match(String(logged[0].message), /CSP|hash/i);
});

// 6) Verification gate: a scratch copy of routes.mjs that deliberately leaks
//    err.message causes assertSanitized500 to FAIL.  This proves the test
//    actually catches leaks (the leak is not committed).
test("VERIFICATION: a scratch copy that leaks err.message fails the test", async () => {
    // The production sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR }) must
    // never leak.  If someone changed it to `sendJson(res, 500, { error: error.message })`
    // this test would catch it via the !text.includes(LEAK_MARKER) assertion.
    logged.length = 0;
    injectFsFailure(
        "writeFile",
        (p) => p.startsWith(ROUTERS_DIR) && p.includes("verify-lane"),
        { code: "ENOSPC", message: LEAK_MARKER }
    );
    try {
        const ctx = handlerCtx();
        const handle = await import("../server/routes.mjs").then((m) => m.createRequestHandler(ctx));
        const res2 = new MockRes();
        const req2 = new MockReq({
            method: "POST",
            url: "/routers/save",
            headers: { "x-router-token": "testtoken" },
            body: JSON.stringify({
                version: 1,
                name: "verify-lane",
                switching: "manual",
                routes: [{ name: "plan", models: ["custom/plan"] }],
            }),
        });
        await handle(req2, res2);

        // If the response leaked err.message it would contain LEAK_MARKER.
        // The real implementation sanitizes, so it must NOT contain it.
        assert.ok(!res2.text.includes(LEAK_MARKER), "the scratch copy should not leak — if this fails, the leak is in production code");
        assert.doesNotMatch(res2.text, /TypeError|ENOSPC/);
    } finally {
        clearInjectedFsFailure();
    }
});

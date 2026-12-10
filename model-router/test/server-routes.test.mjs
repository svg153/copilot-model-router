// Issue #305: focused integration tests for server/routes.mjs.
//
// The dispatcher is exercised through createRequestHandler with a fully mocked
// req/res pair, so no HTTP server is started. The real routing.mjs runs against
// a throwaway COPILOT_HOME, which makes endpoint bodies (routing reads,
// optimistic-concurrency revisions, ClientError mapping) observable. Live-session
// dependencies (catalog/benchmark fetch, post-persist notify) stay injected stubs,
// so the test never needs the Copilot SDK.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so routing.mjs resolves ARTIFACT_DIR to a temp dir.
const home = await mkdtemp(join(tmpdir(), "model-router-305-routes-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({ version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } })
);

const { createRequestHandler } = await import("../server/routes.mjs");
const { GENERIC_INTERNAL_ERROR } = await import("../server/http.mjs");

const stubCatalog = { providers: [{ id: "custom", models: [{ id: "custom/plan" }] }] };
const stubBenchmarks = { rows: [], meta: {}, source: "none" };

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

let logged;
before(() => { logged = []; });
after(async () => { await removeTempDir(home); });

function baseCtx(overrides = {}) {
    const entry = { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 };
    const ctx = {
        entry,
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => stubBenchmarks,
        reportUnexpected: (error) => logged.push(error),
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
    return { ctx, entry };
}

async function invoke(ctx, reqOpts) {
    const req = new MockReq(reqOpts);
    const res = new MockRes();
    await createRequestHandler(ctx)(req, res);
    return res;
}

const post = (url, body, token = "testtoken") => ({ method: "POST", url, headers: { "x-router-token": token }, body: JSON.stringify(body) });

test("GET /routing returns the live routing with a revision and no-store", async () => {
    const res = await invoke(baseCtx().ctx, { url: "/routing" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(res.json.routing.roles.plan.model, "custom/plan");
    assert.match(res.json.revision, /^[0-9a-f]{16}$/);
});

test("GET /defaults, /catalog and /data answer 200 with their payloads", async () => {
    const { ctx } = baseCtx();
    assert.ok((await invoke(ctx, { url: "/defaults" })).json.routing);
    const catalog = await invoke(ctx, { url: "/catalog" });
    assert.deepEqual(catalog.json.catalog, stubCatalog);
    assert.deepEqual(catalog.json.diagnostics.degraded, []);
    assert.deepEqual((await invoke(ctx, { url: "/data" })).json, stubBenchmarks);
});

test("unknown GET path is a 404 not-found JSON reply", async () => {
    const res = await invoke(baseCtx().ctx, { url: "/nope" });
    assert.equal(res.statusCode, 404);
    // Issue #745: every error reply carries its stable machine-readable code.
    assert.deepEqual(res.json, { error: "not found", code: "not-found" });
});

test("unknown POST /routers/* path is a 404 with the not-found code", async () => {
    const res = await invoke(baseCtx().ctx, post("/routers/nope", {}));
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json, { error: "not found", code: "not-found" });
});

test("DNS-rebinding Host guard answers 403 once the port is bound", async () => {
    const { ctx, entry } = baseCtx();
    entry.boundPort = 1234;
    const res = await invoke(ctx, { url: "/routing", headers: { host: "evil.example:1234" } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json.error, "unexpected Host");
    assert.equal(res.json.code, "unexpected-host");
});

test("POST without a matching token is refused before any handler runs", async () => {
    const res = await invoke(baseCtx().ctx, post("/routing", { roles: {} }, "wrong"));
    assert.equal(res.statusCode, 403);
    assert.equal(res.json.error, "missing or invalid X-Router-Token");
    assert.equal(res.json.code, "invalid-router-token");
});

test("POST /routing with valid token and body persists and echoes the new revision", async () => {
    const res = await invoke(baseCtx().ctx, post("/routing", { roles: { plan: { model: "custom/plan" } } }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.applied, true);
    assert.match(res.json.revision, /^[0-9a-f]{16}$/);
    assert.equal(res.headers["Cache-Control"], "no-store");
});

test("malformed JSON body is a curated 400 (ClientError contract)", async () => {
    const res = await invoke(baseCtx().ctx, { method: "POST", url: "/routing", headers: { "x-router-token": "testtoken" }, body: "{not json" });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.error, "request body is not valid JSON");
    // Issue #666: the stable code rides along so the canvas can localize it.
    assert.equal(res.json.code, "invalid-json-body");
});

test("stale baseRevision triggers optimistic-concurrency 412 with the current state", async () => {
    const res = await invoke(baseCtx().ctx, post("/routing", { baseRevision: "0000000000000000", roles: {} }));
    assert.equal(res.statusCode, 412);
    assert.equal(res.json.conflict, true);
    assert.ok(res.json.routing);
});

test("empty routers undo surfaces a ClientError as a 400, not a 500", async () => {
    const res = await invoke(baseCtx().ctx, post("/routers/undo", {}));
    assert.equal(res.statusCode, 400);
    assert.match(res.json.error, /deshacer/i);
});

test("unexpected post-persist failure degrades to a sanitized generic 500", async () => {
    const { ctx } = baseCtx({ notifyAfterPersist: async () => { throw new Error("subagent push blew up"); } });
    const res = await invoke(ctx, post("/routing", { roles: { plan: { model: "custom/plan" } } }));
    assert.equal(res.statusCode, 500);
    assert.equal(res.json.error, GENERIC_INTERNAL_ERROR);
    assert.equal(logged.length, 1, "the detail reaches the machine-local logger");
    assert.match(String(logged[0].message), /blew up/);
});

test("GET /vendor rejects traversal and reports unbundled files as 404", async () => {
    const { ctx } = baseCtx();
    assert.equal((await invoke(ctx, { url: "/vendor/../../etc/passwd.js" })).statusCode, 404);
    const missing = await invoke(ctx, { url: "/vendor/nope.js" });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json.error, "nope.js is not bundled");
    assert.equal(missing.json.code, "vendor-not-bundled");
});

// Issue #920: the on-demand panel chunks («Salud» #890, «Historial» #915) are
// served as same-origin scripts at /panels/<name>.js with no-store.
test("GET /panels/health.js and /panels/history.js serve the on-demand chunk sources", async () => {
    const { ctx } = baseCtx();
    const health = await invoke(ctx, { url: "/panels/health.js" });
    assert.equal(health.statusCode, 200);
    assert.equal(health.headers["Content-Type"], "text/javascript; charset=utf-8");
    assert.equal(health.headers["Cache-Control"], "no-store");
    assert.match(health.body, /function renderRouterHealth/);
    assert.match(health.body, /\/routers\/drift/);
    const history = await invoke(ctx, { url: "/panels/history.js" });
    assert.equal(history.statusCode, 200);
    assert.equal(history.headers["Content-Type"], "text/javascript; charset=utf-8");
    assert.equal(history.headers["Cache-Control"], "no-store");
    assert.match(history.body, /function renderRouterHistory/);
    assert.match(history.body, /\/routers\/history\/restore/);
});

// Issue #770: the /vendor/ handler must read each bundle from disk once and
// serve subsequent requests from the in-memory cache (the files are
// immutable, so the cache lifetime is one server process).
test("GET /vendor caches bundles in memory: single disk read, hit, miss, invalidation", async () => {
    const bundleName = "cache-bundle-770.js";
    const bundlePath = join(artifacts, bundleName);
    const original = "export const marker = 770;\n";
    await writeFile(bundlePath, original);

    const { ctx } = baseCtx();
    // One handler instance is the cache scope — production builds exactly one
    // per server, so requests share its cache.
    const handler = createRequestHandler(ctx);
    const serve = async (reqOpts) => {
        const req = new MockReq(reqOpts);
        const res = new MockRes();
        await handler(req, res);
        return res;
    };

    // First serve: cache miss — disk read plus the immutable-asset headers.
    const first = await serve({ url: `/vendor/${bundleName}` });
    assert.equal(first.statusCode, 200);
    assert.equal(first.headers["Content-Type"], "text/javascript; charset=utf-8");
    assert.equal(first.headers["Cache-Control"], "public, max-age=86400");
    assert.match(first.headers.ETag, /^W\/"[0-9a-f]{32}"$/);
    assert.equal(first.body, original);

    // Cache hit: replace the file on disk, but the cache must keep serving the
    // original bytes — proof the second serve never re-read the disk.
    await writeFile(bundlePath, "export const marker = 999;\n");
    const hit = await serve({ url: `/vendor/${bundleName}` });
    assert.equal(hit.statusCode, 200);
    assert.equal(hit.body, original);
    assert.equal(hit.headers.ETag, first.headers.ETag);

    // Conditional GET: the cached ETag revalidates as a bodyless 304.
    const revalidated = await serve({
        url: `/vendor/${bundleName}`,
        headers: { "if-none-match": first.headers.ETag },
    });
    assert.equal(revalidated.statusCode, 304);
    assert.equal(revalidated.body, "");

    // Cache miss: another basename must not reuse a cached entry.
    const other = await serve({ url: "/vendor/absent-770.js" });
    assert.equal(other.statusCode, 404);
    assert.equal(other.json.code, "vendor-not-bundled");

    // Misses are never cached: a bundle that appears later starts serving.
    await writeFile(join(artifacts, "absent-770.js"), "export const late = true;\n");
    const appeared = await serve({ url: "/vendor/absent-770.js" });
    assert.equal(appeared.statusCode, 200);
    assert.equal(appeared.body, "export const late = true;\n");

    // Invalidation boundary: a fresh handler instance starts cold, so it picks
    // up the on-disk change (an extension update arrives with a restart).
    const freshReq = new MockReq({ url: `/vendor/${bundleName}` });
    const freshRes = new MockRes();
    await createRequestHandler(ctx)(freshReq, freshRes);
    assert.equal(freshRes.statusCode, 200);
    assert.equal(freshRes.body, "export const marker = 999;\n");

    await unlink(bundlePath);
    await unlink(join(artifacts, "absent-770.js"));
});

test("GET /events delegates to the SSE stream and opens it for a valid token", async () => {
    const { ctx, entry } = baseCtx();
    // Issue #467: the token rides in the Authorization header, not the query.
    const res = await invoke(ctx, { url: "/events", headers: { authorization: `Bearer ${entry.token}` } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Content-Type"], "text/event-stream");
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.match(res.body, /^retry: 3000/);
    assert.ok(entry.clients.has(res), "the stream occupies a live slot");
});

// Issue #484: CSP fail-closed — if hash computation returns empty, the server
// must return 500 (never silently fall back to 'unsafe-inline').
test("CSP fails closed when hash computation returns empty hashes", async () => {
    logged.length = 0;
    const { ctx } = baseCtx({
        computeInlineHashes: async () => ({ scriptHashes: [], styleHashes: [] }),
    });
    const res = await invoke(ctx, { url: "/" });
    assert.equal(res.statusCode, 500,
        "CSP hash failure must return HTTP 500, not serve 'unsafe-inline'");
    assert.equal(res.json.error, GENERIC_INTERNAL_ERROR);
    assert.ok(logged.length > 0, "the CSP failure detail must be logged");
    assert.match(String(logged[0].message), /CSP hash/i);
});

// Issue #787: the root HTML document and its precomputed CSP hashes are cached
// in-process, keyed on a fingerprint of the renderHtml inputs. Two consecutive
// requests with unchanged state must trigger exactly ONE render and ONE hash
// computation, and the served bytes must be identical.
test("GET / caches root HTML: two identical requests render and hash once", async () => {
    const counters = { renders: 0, hashes: 0 };
    const { ctx } = baseCtx({
        renderHtml: async (options) => {
            counters.renders += 1;
            return `<html><body>${options.catalog.providers[0].models[0].id}</body></html>`;
        },
        computeInlineHashes: async (html) => {
            counters.hashes += 1;
            return {
                scriptHashes: [`'sha256-${Buffer.from(html).toString("base64")}'`],
                styleHashes: ["'sha256-style-787'"],
            };
        },
    });
    // One handler instance is the cache scope (same as the #770 vendor cache).
    const handler = createRequestHandler(ctx);
    const serve = async () => {
        const res = new MockRes();
        await handler(new MockReq({ url: "/" }), res);
        return res;
    };

    const first = await serve();
    const second = await serve();
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(counters.renders, 1, "the second request must be served from the cache");
    assert.equal(counters.hashes, 1, "CSP hashes must be precomputed only once");
    assert.equal(second.body, first.body);
    assert.equal(second.headers["Content-Security-Policy"], first.headers["Content-Security-Policy"]);
    // The cache is internal only: responses stay no-store (issue #107).
    assert.equal(first.headers["Cache-Control"], "no-store");
    assert.equal(second.headers["Cache-Control"], "no-store");
});

// Issue #787: the cache is content-keyed. When a render input changes (here:
// the catalog), the fingerprint changes, the cache misses, and the new state
// is served — never stale HTML.
test("GET / invalidates the cached root HTML when render inputs change", async () => {
    let catalogState = { providers: [{ id: "custom", models: [{ id: "custom/plan" }] }] };
    const counters = { renders: 0, hashes: 0 };
    const { ctx } = baseCtx({
        fetchCatalog: async () => catalogState,
        renderHtml: async (options) => {
            counters.renders += 1;
            const models = options.catalog.providers[0].models.map((m) => m.id).join(",");
            return `<html><body>${models}</body></html>`;
        },
        computeInlineHashes: async () => {
            counters.hashes += 1;
            return { scriptHashes: ["'sha256-a'"], styleHashes: ["'sha256-b'"] };
        },
    });
    const handler = createRequestHandler(ctx);
    const serve = async () => {
        const res = new MockRes();
        await handler(new MockReq({ url: "/" }), res);
        return res;
    };

    const first = await serve();
    assert.ok(first.body.includes("custom/plan"));

    // Same inputs → cache hit, no extra render/hash work.
    const hit = await serve();
    assert.equal(counters.renders, 1);
    assert.equal(counters.hashes, 1);
    assert.equal(hit.body, first.body);

    // Change a render input: the fingerprint changes → miss → re-render.
    catalogState = { providers: [{ id: "custom", models: [{ id: "custom/plan" }, { id: "custom/second" }] }] };
    const afterChange = await serve();
    assert.equal(afterChange.statusCode, 200);
    assert.ok(afterChange.body.includes("custom/second"), "the new state must be served, not stale HTML");
    assert.notEqual(afterChange.body, first.body);
    assert.equal(counters.renders, 2);
    assert.equal(counters.hashes, 2);

    // The new state is now the cached entry: the next request hits again.
    await serve();
    assert.equal(counters.renders, 2);
});

// Issue #787: caching must not change the served bytes. A cold handler, a warm
// cache hit and a fresh cold handler must all serve byte-identical HTML and the
// same CSP header carrying the real renderer's SHA-256 hashes (no
// 'unsafe-inline'), with no-store preserved on every response.
test("GET / cached output is byte-identical to uncached output with real CSP hashes", async () => {
    const { computeInlineHashes } = await import("../renderer/index.mjs");
    const { ctx } = baseCtx();
    const serveWith = async (handler) => {
        const res = new MockRes();
        await handler(new MockReq({ url: "/" }), res);
        return res;
    };

    const warmHandler = createRequestHandler(ctx);
    const cold = await serveWith(warmHandler);                  // miss: real render + real hashes
    const warm = await serveWith(warmHandler);                  // hit: served from cache
    const freshCold = await serveWith(createRequestHandler(ctx)); // fresh handler starts cold

    for (const res of [cold, warm, freshCold]) {
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["Cache-Control"], "no-store");
        assert.doesNotMatch(res.headers["Content-Security-Policy"], /unsafe-inline/);
    }
    assert.equal(warm.body, cold.body);
    assert.equal(freshCold.body, cold.body);
    assert.equal(warm.headers["Content-Security-Policy"], cold.headers["Content-Security-Policy"]);
    assert.equal(freshCold.headers["Content-Security-Policy"], cold.headers["Content-Security-Policy"]);

    // The CSP pins must be the renderer's real SHA-256 hashes of the served
    // inline <script>/<style> blocks.
    const { scriptHashes, styleHashes } = await computeInlineHashes(cold.body);
    assert.ok(scriptHashes.length > 0 && styleHashes.length > 0);
    for (const hash of [...scriptHashes, ...styleHashes]) {
        assert.ok(cold.headers["Content-Security-Policy"].includes(hash),
            `the CSP header must pin ${hash}`);
    }
});

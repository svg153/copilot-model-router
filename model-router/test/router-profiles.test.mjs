// Issue #736: single-router export/import ("perfiles de router") endpoints.
//
// Uses the server-profiles.test.mjs pattern (invoke + MockReq/MockRes) against
// a throwaway COPILOT_HOME so the real routing.mjs runs on disk but never
// touches the developer's real config.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// ---------------------------------------------------------------------------
// Fixture: a minimal COPILOT_HOME with a valid routing + one router.
// ---------------------------------------------------------------------------
const home = await mkdtemp(join(tmpdir(), "model-router-736-router-profiles-"));
process.env.COPILOT_HOME = home;
const extensions = join(home, "extensions", "model-router");
const artifacts = join(extensions, "artifacts");
const routersDir = join(extensions, "routers");
await mkdir(artifacts, { recursive: true });
await mkdir(routersDir, { recursive: true });

await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" }, execute: { model: "custom/execute" } },
        subagents: { agents: {} },
        activeRouter: "test-router",
    }),
);

await writeFile(
    join(routersDir, "test-router.json"),
    JSON.stringify({
        version: 1,
        name: "test-router",
        displayName: "Test Router",
        description: "Fixture router for #736 tests.",
        switching: "manual",
        routes: [
            { name: "default", models: ["custom/plan"], effort: "high" },
        ],
    }),
);

// ---------------------------------------------------------------------------
// Helpers (copied from server-profiles.test.mjs for isolation).
// ---------------------------------------------------------------------------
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

function baseCtx() {
    return {
        entry: { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 },
        fetchCatalog: async () => ({ providers: [{ id: "custom", models: [{ id: "custom/plan" }, { id: "custom/execute" }] }] }),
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
    await (await import("../server/routes.mjs")).createRequestHandler(ctx)(req, res);
    return res;
}

function post(path, body) {
    return { method: "POST", url: path, headers: { "x-router-token": "testtoken" }, body: JSON.stringify(body) };
}

const { setDefaultCatalogLoader } = await import("../routing.mjs");
const STUB_PROVIDERS = [{ id: "custom", models: [{ id: "custom/plan" }, { id: "custom/execute" }] }];
setDefaultCatalogLoader(async () => STUB_PROVIDERS);

after(async () => {
    setDefaultCatalogLoader(null);
    await rm(home, { recursive: true, force: true });
});

const ROUTER_PROFILE_FORMAT = "copilot-model-router-router-profile";

// Recursively collects every object key in a JSON value.
function collectKeys(value, out = new Set()) {
    if (Array.isArray(value)) {
        for (const item of value) collectKeys(item, out);
        return out;
    }
    if (value && typeof value === "object") {
        for (const [key, item] of Object.entries(value)) {
            out.add(key);
            collectKeys(item, out);
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// GET /routers/export-router
// ---------------------------------------------------------------------------
test("GET /routers/export-router returns the whitelisted profile with no-store", async () => {
    const res = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=test-router" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const profile = res.json;
    assert.equal(profile.format, ROUTER_PROFILE_FORMAT);
    assert.equal(profile.version, 1);
    assert.ok(typeof profile.exportedAt === "string" && profile.exportedAt);
    assert.equal(profile.router.name, "test-router");
    assert.equal(profile.router.displayName, "Test Router");
    assert.equal(profile.router.switching, "manual");
    assert.deepEqual(profile.router.routes, [{ name: "default", models: ["custom/plan"], effort: "high", enforcement: "preferred" }]);
});

test("GET /routers/export-router export contains no secret-like keys", async () => {
    const res = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=test-router" });
    const keys = collectKeys(res.json);
    const secretish = [...keys].filter((key) => /secret|token|api[-_]?key|password|credential/i.test(key));
    assert.deepEqual(secretish, [], `export must not expose secret-like keys, got: ${secretish.join(", ")}`);
});

test("GET /routers/export-router rejects an unknown router with a curated 400", async () => {
    const res = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=nope-router" });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-not-found");
});

test("GET /routers/export-router rejects an unsafe name without echoing it", async () => {
    const res = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=" + encodeURIComponent("../../evil") });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "invalid-router-name");
    assert.ok(!res.body.includes("../../evil"), "raw name must never be echoed");
});

test("GET /routers/export-router rejects a missing name", async () => {
    const res = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router" });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "invalid-router-name");
});

// ---------------------------------------------------------------------------
// POST /routers/import-router — happy path + round-trip
// ---------------------------------------------------------------------------
test("export → import round-trip reproduces the router byte-for-byte", async () => {
    const ctx = baseCtx();
    const exported = await invoke(ctx, { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;

    const res = await invoke(ctx, post("/routers/import-router", profile));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.router.name, "test-router");
    assert.ok(typeof res.json.revision === "string" && res.json.revision);
    assert.equal(typeof res.json.undos, "number");

    // The re-normalized router document must match what was exported.
    assert.deepEqual(res.json.router, profile.router);

    // Importing the same router again replaces it — the document stays identical.
    const again = await invoke(ctx, post("/routers/import-router", { ...profile, baseRevision: res.json.revision }));
    assert.equal(again.statusCode, 200);
    assert.deepEqual(again.json.router, profile.router);
});

test("POST /routers/import-router adds a router that does not exist yet", async () => {
    const ctx = baseCtx();
    const exported = await invoke(ctx, { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;
    profile.router.name = "second-router";
    profile.router.displayName = "Second Router";
    profile.router.routes = [{ name: "quick", models: ["custom/execute"] }];

    const res = await invoke(ctx, post("/routers/import-router", profile));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.router.name, "second-router");
    const stored = await readFile(join(routersDir, "second-router.json"), "utf8");
    const doc = JSON.parse(stored);
    assert.equal(doc.name, "second-router");
    assert.deepEqual(doc.routes, [{ name: "quick", models: ["custom/execute"], enforcement: "preferred" }]);
});

// ---------------------------------------------------------------------------
// POST /routers/import-router — strict validation (all curated 4xx)
// ---------------------------------------------------------------------------
test("import rejects a non-object payload", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-router", ["not", "an", "object"]));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-invalid");
});

test("import rejects a whole-profile export (#642 format)", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-router", {
        format: "copilot-model-router-profile",
        version: 1,
        exportedAt: new Date().toISOString(),
        routing: { version: 1, roles: {} },
        routers: [],
    }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-bad-format");
});

test("import rejects an unknown version without echoing the raw value", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-router", {
        format: ROUTER_PROFILE_FORMAT,
        version: "9999-injected",
        router: { version: 1, name: "test-router", switching: "manual", routes: [] },
    }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-bad-version");
    assert.ok(!res.body.includes("9999-injected"), "raw version must never be echoed");
});

test("import rejects a profile without a router object", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-router", {
        format: ROUTER_PROFILE_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
    }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-missing-router");
});

test("import rejects unknown top-level fields", async () => {
    const exported = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;
    profile.extra = "whatever";
    const res = await invoke(baseCtx(), post("/routers/import-router", profile));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-unknown-fields");
});

test("import rejects a secret injected inside the router document", async () => {
    const exported = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;
    profile.router.token = "ghp_INJECTEDSECRET000";
    const res = await invoke(baseCtx(), post("/routers/import-router", profile));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-unknown-fields");
    assert.ok(!res.body.includes("ghp_INJECTEDSECRET000"), "injected secret must never be echoed");
});

test("import rejects unknown fields inside a route", async () => {
    const exported = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;
    profile.router.routes[0].api_key = "leaked";
    const res = await invoke(baseCtx(), post("/routers/import-router", profile));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-unknown-fields");
});

test("import rejects pins the catalog cannot confirm", async () => {
    const exported = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;
    // A bare id the catalog cannot confirm: prefixed ids ("other/big") are
    // always accepted by resolveOrNull, so the unresolvable pin has no slash.
    profile.router.routes = [{ name: "default", models: ["ghost"] }];
    const res = await invoke(baseCtx(), post("/routers/import-router", profile));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "pins-unconfirmed");
});

test("import rejects an unsafe router name", async () => {
    const exported = await invoke(baseCtx(), { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;
    profile.router.name = "../evil";
    const res = await invoke(baseCtx(), post("/routers/import-router", profile));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "invalid-router-name");
});

test("import with a stale baseRevision answers 412 revision-conflict", async () => {
    const ctx = baseCtx();
    const exported = await invoke(ctx, { method: "GET", url: "/routers/export-router?name=test-router" });
    const profile = exported.json;

    // Land a first write to move the routers revision forward.
    const first = await invoke(ctx, post("/routers/import-router", profile));
    assert.equal(first.statusCode, 200);
    assert.ok(typeof first.json.revision === "string" && first.json.revision);
    // Now replay the profile against a stale revision: conflict → 412.
    const stale = await invoke(ctx, post("/routers/import-router", { ...profile, baseRevision: "0".repeat(64) }));
    assert.equal(stale.statusCode, 412);
    assert.equal(stale.json.code, "revision-conflict");
});

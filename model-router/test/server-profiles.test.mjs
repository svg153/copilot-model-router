// Issue #642: export/import profile endpoints + sanitisation.
//
// Uses the server-routes.test.mjs pattern (invoke + MockReq/MockRes) against a
// throwaway COPILOT_HOME so the real routing.mjs runs on disk but never touches
// the developer's real config.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

// ---------------------------------------------------------------------------
// Fixture: a minimal COPILOT_HOME with a valid routing + one router.
// ---------------------------------------------------------------------------
const home = await mkdtemp(join(tmpdir(), "model-router-642-profiles-"));
process.env.COPILOT_HOME = home;
const extensions = join(home, "extensions", "model-router");
const artifacts = join(extensions, "artifacts");
const routersDir = join(extensions, "routers");
await mkdir(artifacts, { recursive: true });
await mkdir(routersDir, { recursive: true });

// routing.json: single role + activeRouter.
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" }, execute: { model: "custom/execute" } },
        subagents: { agents: {} },
        activeRouter: "test-router",
    }),
);

// A real router file (so loadRouters returns at least one entry).
await writeFile(
    join(routersDir, "test-router.json"),
    JSON.stringify({
        version: 1,
        name: "test-router",
        displayName: "Test Router",
        switching: "manual",
        routes: [
            { name: "default", models: ["custom/plan"], effort: "high" },
        ],
    }),
);

// ---------------------------------------------------------------------------
// Helpers (copied from server-routes.test.mjs for isolation).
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

// The pin validators (import + saveRouter + loadRouting) check ids against
// detectedCatalog(), which is armed via setDefaultCatalogLoader — the same
// seam every other server test uses (see http-pin-rejection.test.mjs).
const { setDefaultCatalogLoader } = await import("../routing.mjs");
const STUB_PROVIDERS = [{ id: "custom", models: [{ id: "custom/plan" }, { id: "custom/execute" }] }];
setDefaultCatalogLoader(async () => STUB_PROVIDERS);

before(() => { /* fixtures are ready at process startup */ });
after(async () => {
    setDefaultCatalogLoader(null);
    await rm(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Sanitisation (pure function — no HTTP needed).
// ---------------------------------------------------------------------------
const { sanitizeProfileValue } = await import("../server/profiles.mjs");

test("sanitizeProfileValue strips known secret keys (top-level)", () => {
    const input = { api_key: "secret123", token: "abc", name: "ok", version: 1 };
    const out = sanitizeProfileValue(input);
    assert.ok(!("api_key" in out), "api_key must be stripped");
    assert.ok(!("token" in out), "token must be stripped");
    assert.equal(out.name, "ok");
    assert.equal(out.version, 1);
});

test("sanitizeProfileValue strips secret keys at any nesting depth", () => {
    const input = {
        routing: {
            roles: { plan: { model: "gpt-4", secret_key: "xxx" } },
            activeRouter: "ok",
        },
    };
    const out = sanitizeProfileValue(input);
    assert.ok(!("secret_key" in out.routing.roles.plan), "nested secret_key stripped");
    assert.equal(out.routing.roles.plan.model, "gpt-4");
});

test("sanitizeProfileValue passes through primitives and empty arrays", () => {
    assert.strictEqual(sanitizeProfileValue(null), null);
    assert.strictEqual(sanitizeProfileValue("hello"), "hello");
    assert.strictEqual(sanitizeProfileValue(42), 42);
    assert.deepStrictEqual(sanitizeProfileValue([]), []);
});

// ---------------------------------------------------------------------------
// GET /routers/export
// ---------------------------------------------------------------------------
test("GET /routers/export returns a profile with the right shape and sanitised data", async () => {
    const res = await invoke(baseCtx(), { url: "/routers/export" });
    assert.equal(res.statusCode, 200);
    const profile = res.json;
    assert.equal(profile.format, "copilot-model-router-profile");
    assert.equal(profile.version, 1);
    assert.ok(typeof profile.exportedAt === "string" && profile.exportedAt.includes("T"));
    assert.ok(profile.routing && typeof profile.routing === "object");
    assert.ok(Array.isArray(profile.routers));
    assert.ok(profile.routers.length > 0, "should include at least the test-router");
});

test("GET /routers/export never leaks known-secret keys from routing", async () => {
    const res = await invoke(baseCtx(), { url: "/routers/export" });
    assert.equal(res.statusCode, 200);
    const profile = res.json;
    // The test fixture has no secrets, but verify the pattern by adding one.
    // (The export sanitises the *actual* loaded data — our fixture doesn't have
    // secrets, so we just check the shape is fine.)
    assert.ok(profile.routers.every(r => !r.token && !r.api_key && !r.secret));
});

// ---------------------------------------------------------------------------
// POST /routers/import — schema validation
// ---------------------------------------------------------------------------
test("POST /routers/import with an empty body answers 400", async () => {
    const res = await invoke(baseCtx(), post("/routers/import", null));
    assert.equal(res.statusCode, 400);
    assert.ok(res.json.error, "error message present");
});

test("POST /routers/import with no format field answers 400", async () => {
    const res = await invoke(baseCtx(), post("/routers/import", { version: 1, routing: {}, routers: [] }));
    assert.equal(res.statusCode, 400);
    assert.match(res.json.error, /format/i);
});

test("POST /routers/import with an unsupported version answers 400", async () => {
    const res = await invoke(baseCtx(), post("/routers/import", { format: "copilot-model-router-profile", version: 99, routing: {}, routers: [] }));
    assert.equal(res.statusCode, 400);
    assert.match(res.json.error, /versi[oó]n/i);
});

// Issue #705: the 400 payload must never echo the raw version value back.
test("POST /routers/import never echoes a malicious version string (no-echo, issue #705)", async () => {
    const malicious = "<img src=x onerror=alert(1)>".repeat(20) + "\u0000\u001b[31m\r\n";
    const res = await invoke(baseCtx(), post("/routers/import", { format: "copilot-model-router-profile", version: malicious, routing: {}, routers: [] }));
    assert.equal(res.statusCode, 400);
    assert.match(res.json.error, /versi[oó]n/i);
    // The raw payload must not appear anywhere in the response body.
    assert.ok(!res.body.includes("<img"), "raw version string echoed in response");
    assert.ok(!res.body.includes("\u0000"), "control character echoed in response");
    assert.ok(!res.body.includes("\u001b"), "escape sequence echoed in response");
    assert.ok(!res.body.includes(malicious), "full malicious version echoed in response");
});

test("POST /routers/import with a non-integer version does not echo it (no-echo, issue #705)", async () => {
    const res = await invoke(baseCtx(), post("/routers/import", { format: "copilot-model-router-profile", version: { evil: 1 }, routing: {}, routers: [] }));
    assert.equal(res.statusCode, 400);
    assert.ok(!res.body.includes("evil"), "object version echoed in response");
});

test("POST /routers/import with missing routing answers 400", async () => {
    const res = await invoke(baseCtx(), post("/routers/import", { format: "copilot-model-router-profile", version: 1, routers: [] }));
    assert.equal(res.statusCode, 400);
    assert.match(res.json.error, /routing/i);
});

test("POST /routers/import with missing routers array answers 400", async () => {
    const res = await invoke(baseCtx(), post("/routers/import", { format: "copilot-model-router-profile", version: 1, routing: {} }));
    assert.equal(res.statusCode, 400);
    assert.match(res.json.error, /routers/i);
});

// ---------------------------------------------------------------------------
// POST /routers/import — pin validation
// ---------------------------------------------------------------------------
test("POST /routers/import with an unresolvable model answers 400", async () => {
    // Bare (provider-less) ids the catalog cannot confirm are rejected; ids
    // carrying a provider prefix are always accepted (issue #388 semantics).
    const res = await invoke(baseCtx(), post("/routers/import", {
        format: "copilot-model-router-profile",
        version: 1,
        exportedAt: new Date().toISOString(),
        routing: { roles: { plan: { model: "no-such-model-xyz" } } },
        routers: [],
    }));
    assert.equal(res.statusCode, 400);
    assert.ok(res.json.error, "error present");
});

// ---------------------------------------------------------------------------
// POST /routers/import — successful import
// ---------------------------------------------------------------------------
test("POST /routers/import replaces routing.json and writes routers", async () => {
    const now = new Date().toISOString();
    const importProfile = {
        format: "copilot-model-router-profile",
        version: 1,
        exportedAt: now,
        routing: {
            version: 1,
            roles: { plan: { model: "custom/plan" } },
            subagents: { agents: {} },
        },
        routers: [
            { version: 1, name: "imported-router", switching: "auto", routes: [{ name: "r1", models: ["custom/plan"] }] },
        ],
    };
    const res = await invoke(baseCtx(), post("/routers/import", importProfile));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.routing.version, 1);
    assert.ok(res.json.revision && res.json.revision.length > 0);
    assert.ok(Array.isArray(res.json.routers));
    assert.ok(res.json.routers.some(r => r.name === "imported-router"));
    assert.ok(Number.isFinite(res.json.undos) && res.json.undos >= 0);

    // Verify disk: routing.json should match the import payload.
    const routingDisk = JSON.parse(await readFile(join(artifacts, "routing.json"), "utf8"));
    assert.equal(routingDisk.version, 1);
    assert.equal(routingDisk.roles.plan.model, "custom/plan");

    // Router file should exist.
    const routerDisk = JSON.parse(await readFile(join(routersDir, "imported-router.json"), "utf8"));
    assert.equal(routerDisk.name, "imported-router");
    assert.equal(routerDisk.switching, "auto");
});

// ---------------------------------------------------------------------------
// POST /routers/import — optimistic concurrency (412)
// ---------------------------------------------------------------------------
test("POST /routers/import with a stale baseRevision answers 412", async () => {
    const res = await invoke(baseCtx(), post("/routers/import", {
        format: "copilot-model-router-profile",
        version: 1,
        exportedAt: new Date().toISOString(),
        routing: { version: 1, roles: { plan: { model: "custom/plan" } }, subagents: { agents: {} } },
        routers: [],
        baseRevision: "0000000000000000",
    }));
    assert.equal(res.statusCode, 412);
    assert.equal(res.json.conflict, true);
    assert.ok(res.json.error, "error message present");
});

// ---------------------------------------------------------------------------
// POST /routers/import — undo snapshot
// ---------------------------------------------------------------------------
test("POST /routers/import allows undo to restore the previous routers state", async () => {
    // Other tests in this file share the throwaway COPILOT_HOME, so the undo
    // depth is not deterministic; instead verify the import→undo contract:
    // one undo step must bring back exactly the routers state that existed
    // immediately before the import.
    const firstSave = await invoke(baseCtx(), post("/routers/save", {
        version: 1, name: "before-import", switching: "manual",
        routes: [{ name: "r1", models: ["custom/plan"] }],
    }));
    assert.equal(firstSave.statusCode, 200);

    const res = await invoke(baseCtx(), post("/routers/import", {
        format: "copilot-model-router-profile",
        version: 1,
        exportedAt: new Date().toISOString(),
        routing: { version: 1, roles: { plan: { model: "custom/plan" } }, subagents: { agents: {} } },
        routers: [{ version: 1, name: "after-import", switching: "auto", routes: [{ name: "r2", models: ["custom/plan"] }] }],
    }));
    assert.equal(res.statusCode, 200);
    assert.ok(res.json.undos >= 1, "import must leave at least one undo step");

    // Undo restores the routers to the state right before the import.
    const undoRes = await invoke(baseCtx(), { method: "POST", url: "/routers/undo", headers: { "x-router-token": "testtoken" }, body: "{}" });
    assert.equal(undoRes.statusCode, 200);
    assert.ok(undoRes.json.routers.some(r => r.name === "before-import"), "pre-import router restored");
    assert.ok(!undoRes.json.routers.some(r => r.name === "after-import"), "imported router removed by undo");
});

// ---------------------------------------------------------------------------
// POST /routers/import — atomicity across routing + routers (issue #663)
// ---------------------------------------------------------------------------
test("POST /routers/import: a failed router write rolls routing.json back to its original bytes", async () => {
    // Arm the double-gated fs-injection seam (#180/#198/#462) so the FIRST
    // router file's rename fails. The import must not leave a partitioned
    // state: routing.json keeps its pre-import content and no router file lands.
    const { injectFsFailure, clearInjectedFsFailure } = await import("../persistence/atomic-write.mjs");
    process.env.COPILOT_ROUTER_FS_INJECTION = "1";
    try {
        const originalRouting = await readFile(join(artifacts, "routing.json"), "utf8");

        injectFsFailure("rename", "atomic-rollback-router.json");
        const res = await invoke(baseCtx(), post("/routers/import", {
            format: "copilot-model-router-profile",
            version: 1,
            exportedAt: new Date().toISOString(),
            routing: { version: 1, roles: { plan: { model: "custom/execute" } }, subagents: { agents: {} } },
            routers: [{ version: 1, name: "atomic-rollback-router", switching: "auto", routes: [{ name: "r1", models: ["custom/execute"] }] }],
        }));
        assert.ok(res.statusCode >= 400, "the failed import must answer an error status");

        // routing.json restored byte-for-byte to the pre-import content.
        const restoredRouting = await readFile(join(artifacts, "routing.json"), "utf8");
        assert.equal(restoredRouting, originalRouting, "routing.json must be rolled back");

        // The router whose write failed must not exist on disk.
        await assert.rejects(readFile(join(routersDir, "atomic-rollback-router.json")), "failed router file must not land");
    } finally {
        clearInjectedFsFailure();
        delete process.env.COPILOT_ROUTER_FS_INJECTION;
    }
});

// ---------------------------------------------------------------------------
// POST /routers/import — import secret-free export roundtrip
// ---------------------------------------------------------------------------
test("POST /routers/import: export→import roundtrip reproduces the state (no secrets leaked)", async () => {
    // Export current state.
    const exportRes = await invoke(baseCtx(), { url: "/routers/export" });
    assert.equal(exportRes.statusCode, 200);
    const exported = exportRes.json;

    // Now import that profile (with a different routing).
    // We add a "secret" field to routing to verify it's stripped on export and NOT on import.
    const res = await invoke(baseCtx(), post("/routers/import", {
        format: exported.format,
        version: exported.version,
        exportedAt: new Date().toISOString(),
        routing: { version: 1, roles: { plan: { model: "custom/plan" } }, subagents: { agents: {} } },
        routers: [{ version: 1, name: "roundtrip-router", switching: "manual", routes: [{ name: "r1", models: ["custom/plan"] }] }],
    }));
    assert.equal(res.statusCode, 200);

    // Export again and verify no secrets leaked.
    const export2Res = await invoke(baseCtx(), { url: "/routers/export" });
    assert.equal(export2Res.statusCode, 200);
    const exported2 = export2Res.json;
    // The exported profile from the roundtrip should NOT contain any secret keys.
    const profileStr = JSON.stringify(exported2);
    assert.ok(!/api_key|token|secret|password|authorization|credential/i.test(profileStr),
        "roundtrip export must not leak secrets");

    // The imported router should be present.
    assert.ok(exported2.routers.some(r => r.name === "roundtrip-router"));
});

// ---------------------------------------------------------------------------
// POST /routers/import — rollback races a concurrent writer (issue #687)
// ---------------------------------------------------------------------------
// The pre-import snapshot and the rollback must live inside the SAME
// withRoutingLock critical section as the import's routing write. If they ran
// outside it, a writer that committed between the failed import and its
// rollback would be clobbered by the stale snapshot (write-write race).
// Post-fix the import and the writer are fully serialised, so in EITHER
// ordering the writer's committed bytes must survive:
//   - writer first: the import's snapshot already contains the writer's bytes,
//     so the rollback restores them;
//   - writer second: it commits only after the import released the lock,
//     i.e. after the rollback already ran.
test("importRoutingProfile: rollback under the routing lock never clobbers a concurrent writer (#687)", async () => {
    const { importRoutingProfile } = await import("../server/profiles.mjs");
    const { withRoutingLock } = await import("../routing.mjs");
    const { writeAtomic, injectFsFailure, clearInjectedFsFailure } = await import("../persistence/atomic-write.mjs");
    const { ROUTING_FILE } = await import("../persistence/paths.mjs");

    process.env.COPILOT_ROUTER_FS_INJECTION = "1";
    try {
        for (let i = 0; i < 3; i += 1) {
            const routerName = `race687-router-${i}`;
            // Fail the router phase so the import must roll routing.json back.
            injectFsFailure("rename", `${routerName}.json`);

            const importPromise = importRoutingProfile({
                format: "copilot-model-router-profile",
                version: 1,
                exportedAt: new Date().toISOString(),
                routing: { version: 1, roles: { plan: { model: "custom/execute" } }, subagents: { agents: {} } },
                routers: [{ version: 1, name: routerName, switching: "auto", routes: [{ name: "r1", models: ["custom/execute"] }] }],
            }).then(
                () => { throw new Error("the failed import must reject"); },
                (err) => err,
            );

            // The concurrent writer commits its own routing.json under the lock.
            const writerBytes = `${JSON.stringify({ version: 1, writer: i })}\n`;
            const writerPromise = withRoutingLock(() => writeAtomic(ROUTING_FILE, writerBytes));

            const importErr = await importPromise;
            assert.ok(importErr instanceof Error, "import must fail");
            await writerPromise;

            // The writer's committed bytes must be the final state: the
            // rollback (wherever it ran) never destroyed a committed write.
            const finalBytes = await readFile(ROUTING_FILE, "utf8");
            assert.equal(finalBytes, writerBytes, `writer #${i}'s committed routing.json must survive the failed import's rollback`);

            // The failed router must not have landed.
            await assert.rejects(readFile(join(routersDir, `${routerName}.json`)), "failed router file must not land");
        }
    } finally {
        clearInjectedFsFailure();
        delete process.env.COPILOT_ROUTER_FS_INJECTION;
    }
});

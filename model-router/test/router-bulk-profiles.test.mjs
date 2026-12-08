// Issue #750: bulk export/import of routers with selection
// ("exportación/importación en lote"). Mirrors the router-profiles.test.mjs
// pattern (invoke + MockReq/MockRes) against a throwaway COPILOT_HOME with two
// fixture routers so the real routing.mjs runs on disk but never touches the
// developer's real config.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// ---------------------------------------------------------------------------
// Fixture: a minimal COPILOT_HOME with a valid routing + two routers.
// ---------------------------------------------------------------------------
const home = await mkdtemp(join(tmpdir(), "model-router-750-bulk-"));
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
        activeRouter: "bulk-one",
    }),
);

const ROUTER_ONE = {
    version: 1,
    name: "bulk-one",
    displayName: "Bulk One",
    description: "First fixture router for #750 tests.",
    switching: "manual",
    routes: [{ name: "default", models: ["custom/plan"], effort: "high" }],
};
const ROUTER_TWO = {
    version: 1,
    name: "bulk-two",
    switching: "auto",
    routes: [
        { name: "quick", models: ["custom/execute"] },
        { name: "deep", models: ["custom/plan"], effort: "high", enforcement: "required" },
    ],
};
await writeFile(join(routersDir, "bulk-one.json"), JSON.stringify(ROUTER_ONE));
await writeFile(join(routersDir, "bulk-two.json"), JSON.stringify(ROUTER_TWO));

// ---------------------------------------------------------------------------
// Helpers (copied from router-profiles.test.mjs for isolation).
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
        sseHeartbeatsMs: 20_000,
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

const BULK_FORMAT = "copilot-model-router-bulk-router-profile";

function bulkExportBody() {
    return {
        format: BULK_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        routers: [structuredClone(ROUTER_ONE), structuredClone(ROUTER_TWO)],
    };
}

// ---------------------------------------------------------------------------
// GET /routers/export-bulk
// ---------------------------------------------------------------------------
test("GET /routers/export-bulk exports the selected routers with no-store", async () => {
    const res = await invoke(baseCtx(), {
        method: "GET",
        url: "/routers/export-bulk?name=bulk-one&name=bulk-two",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    const profile = res.json;
    assert.equal(profile.format, BULK_FORMAT);
    assert.equal(profile.version, 1);
    assert.ok(typeof profile.exportedAt === "string" && profile.exportedAt);
    assert.equal(profile.routers.length, 2);
    assert.deepEqual(profile.routers.map((r) => r.name), ["bulk-one", "bulk-two"]);
    assert.deepEqual(profile.routers[0].routes, [
        { name: "default", models: ["custom/plan"], effort: "high", enforcement: "preferred" },
    ]);
    assert.equal(profile.routers[1].switching, "auto");
});

test("GET /routers/export-bulk bulk export contains no secret-like keys", async () => {
    const res = await invoke(baseCtx(), {
        method: "GET",
        url: "/routers/export-bulk?name=bulk-one&name=bulk-two",
    });
    const keys = new Set();
    const walk = (value) => {
        if (Array.isArray(value)) return value.forEach(walk);
        if (value && typeof value === "object") {
            for (const [key, item] of Object.entries(value)) { keys.add(key); walk(item); }
        }
    };
    walk(res.json);
    const secretish = [...keys].filter((key) => /secret|token|api[-_]?key|password|credential/i.test(key));
    assert.deepEqual(secretish, [], `bulk export must not expose secret-like keys, got: ${secretish.join(", ")}`);
});

test("GET /routers/export-bulk rejects an empty selection", async () => {
    const res = await invoke(baseCtx(), { method: "GET", url: "/routers/export-bulk" });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-missing-routers");
});

test("GET /routers/export-bulk rejects an unknown router", async () => {
    const res = await invoke(baseCtx(), { method: "GET", url: "/routers/export-bulk?name=ghost-router" });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-not-found");
});

test("GET /routers/export-bulk rejects an unsafe name without echoing it", async () => {
    const res = await invoke(baseCtx(), {
        method: "GET",
        url: "/routers/export-bulk?name=" + encodeURIComponent("../../evil"),
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "invalid-router-name");
    assert.ok(!res.body.includes("../../evil"), "raw name must never be echoed");
});

// ---------------------------------------------------------------------------
// POST /routers/import-bulk — happy path + round-trip
// ---------------------------------------------------------------------------
test("export → import-bulk round-trip reproduces both routers", async () => {
    const ctx = baseCtx();
    const exported = await invoke(ctx, {
        method: "GET",
        url: "/routers/export-bulk?name=bulk-one&name=bulk-two",
    });
    const profile = exported.json;

    const res = await invoke(ctx, post("/routers/import-bulk", profile));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.imported, 2);
    assert.deepEqual(res.json.results, [{ name: "bulk-one", ok: true }, { name: "bulk-two", ok: true }]);
    assert.ok(typeof res.json.revision === "string" && res.json.revision);
    assert.equal(typeof res.json.undos, "number");
});

test("POST /routers/import-bulk adds a router that does not exist yet", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-bulk", {
        format: BULK_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        routers: [{ version: 1, name: "bulk-new", switching: "manual", routes: [{ name: "solo", models: ["custom/execute"] }] }],
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.imported, 1);
    const stored = JSON.parse(await readFile(join(routersDir, "bulk-new.json"), "utf8"));
    assert.equal(stored.name, "bulk-new");
});

// ---------------------------------------------------------------------------
// POST /routers/import-bulk — priority round-trip (issue #763)
// ---------------------------------------------------------------------------
const ROUTER_PRIO = {
    version: 1,
    name: "bulk-prio",
    switching: "manual",
    priority: 2,
    routes: [{ name: "default", models: ["custom/execute"] }],
};

test("export → import-bulk round-trip preserves the priority field (issue #763)", async () => {
    await writeFile(join(routersDir, "bulk-prio.json"), JSON.stringify(ROUTER_PRIO));
    const ctx = baseCtx();
    const exported = await invoke(ctx, {
        method: "GET",
        url: "/routers/export-bulk?name=bulk-prio",
    });
    assert.equal(exported.statusCode, 200, exported.body);
    // The export must carry the priority instead of dropping it...
    assert.equal(exported.json.routers[0].priority, 2);

    // ...and the bulk import must accept and persist it unchanged.
    const res = await invoke(ctx, post("/routers/import-bulk", exported.json));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json.imported, 1);
    const stored = JSON.parse(await readFile(join(routersDir, "bulk-prio.json"), "utf8"));
    assert.equal(stored.priority, 2);
});

test("import-bulk accepts priority 0 and preserves it (issue #763)", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-bulk", {
        format: BULK_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        routers: [{ ...ROUTER_PRIO, name: "bulk-prio-zero", priority: 0 }],
    }));
    assert.equal(res.statusCode, 200, res.body);
    const stored = JSON.parse(await readFile(join(routersDir, "bulk-prio-zero.json"), "utf8"));
    assert.equal(stored.priority, 0);
});

test("import-bulk rejects an invalid priority with the routing-core error (issue #763)", async () => {
    const before = (await readdir(routersDir)).sort();
    for (const bad of [-1, 1.5, "3"]) {
        const body = bulkExportBody();
        body.routers = [{ ...ROUTER_PRIO, name: "bulk-prio-bad", priority: bad }];
        const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(res.json.code, "bulk-router-profile-invalid-items");
        assert.equal(res.json.items[0].ok, false);
        // Same validation as routing-core: safe integer >= 0.
        assert.equal(res.json.items[0].code, "invalid-router-doc");
    }
    assert.deepEqual((await readdir(routersDir)).sort(), before, "no router may be written when validation fails");
});

// ---------------------------------------------------------------------------
// POST /routers/import-bulk — write-phase rollback (issue #760)
// ---------------------------------------------------------------------------
test("import-bulk: a fully successful bulk write is unchanged (issue #760)", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-bulk", {
        format: BULK_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        routers: [
            { version: 1, name: "bulk760-ok-a", switching: "manual", routes: [{ name: "r1", models: ["custom/execute"] }] },
            { version: 1, name: "bulk760-ok-b", switching: "auto", routes: [{ name: "r1", models: ["custom/plan"], effort: "high" }] },
            { version: 1, name: "bulk760-ok-c", switching: "manual", routes: [{ name: "r1", models: ["custom/execute"] }] },
        ],
    }));
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json.imported, 3);
    assert.deepEqual(res.json.results, [
        { name: "bulk760-ok-a", ok: true },
        { name: "bulk760-ok-b", ok: true },
        { name: "bulk760-ok-c", ok: true },
    ]);
    for (const name of ["bulk760-ok-a", "bulk760-ok-b", "bulk760-ok-c"]) {
        const stored = JSON.parse(await readFile(join(routersDir, `${name}.json`), "utf8"));
        assert.equal(stored.name, name);
    }
});

test("import-bulk: a failed intermediate write rolls every previously written router back (issue #760)", async () => {
    // Arm the double-gated fs-injection seam (#180/#198/#462) so the rename of
    // the SECOND router's file fails. The write loop must restore the routers
    // written before it (none of the three may land) and drop the undo levels
    // this run pushed, answering a curated 400 instead of a raw 500.
    const { injectFsFailure, clearInjectedFsFailure } = await import("../persistence/atomic-write.mjs");
    const { routersUndoDepth } = await import("../routing.mjs");
    process.env.COPILOT_ROUTER_FS_INJECTION = "1";
    try {
        const before = {
            one: await readFile(join(routersDir, "bulk-one.json"), "utf8"),
            two: await readFile(join(routersDir, "bulk-two.json"), "utf8"),
            files: (await readdir(routersDir)).sort(),
            depth: await routersUndoDepth(),
        };
        injectFsFailure("rename", "bulk760-fail.json");
        const res = await invoke(baseCtx(), post("/routers/import-bulk", {
            format: BULK_FORMAT,
            version: 1,
            exportedAt: new Date().toISOString(),
            routers: [
                { version: 1, name: "bulk760-first", switching: "manual", routes: [{ name: "r1", models: ["custom/execute"] }] },
                { version: 1, name: "bulk760-fail", switching: "manual", routes: [{ name: "r1", models: ["custom/execute"] }] },
                { version: 1, name: "bulk760-third", switching: "manual", routes: [{ name: "r1", models: ["custom/execute"] }] },
            ],
        }));
        // The raw persistence failure surfaces as a curated 400, never a 500.
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(res.json.code, "bulk-router-profile-write-failed");

        // Pre-existing routers keep their exact pre-import bytes...
        assert.equal(await readFile(join(routersDir, "bulk-one.json"), "utf8"), before.one);
        assert.equal(await readFile(join(routersDir, "bulk-two.json"), "utf8"), before.two);
        // ...and none of the run's routers lands on disk.
        for (const name of ["bulk760-first", "bulk760-fail", "bulk760-third"]) {
            await assert.rejects(readFile(join(routersDir, `${name}.json`)), `${name} must not survive the rollback`);
        }
        assert.deepEqual((await readdir(routersDir)).sort(), before.files, "router directory must match its pre-import state");
        // The undo stack is back to its pre-import depth: /routers/undo can
        // never resurrect the partial import.
        assert.equal(await routersUndoDepth(), before.depth, "rollback must drop the undo levels this run pushed");
    } finally {
        clearInjectedFsFailure();
        delete process.env.COPILOT_ROUTER_FS_INJECTION;
    }
});

// ---------------------------------------------------------------------------
// POST /routers/import-bulk — strict validation (all curated 4xx)
// ---------------------------------------------------------------------------
test("import-bulk rejects a non-object payload", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-bulk", ["not", "an", "object"]));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-invalid");
});

test("import-bulk rejects a single-router profile (#736 format)", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-bulk", {
        format: "copilot-model-router-router-profile",
        version: 1,
        exportedAt: new Date().toISOString(),
        router: ROUTER_ONE,
    }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-bad-format");
});

test("import-bulk rejects a single router document via import-router (#736 side)", async () => {
    const res = await invoke(baseCtx(), post("/routers/import-router", bulkExportBody()));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "router-profile-bad-format");
});

test("import-bulk rejects an unknown version without echoing the raw value", async () => {
    const body = bulkExportBody();
    body.version = "9999-injected";
    const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-bad-version");
    assert.ok(!res.body.includes("9999-injected"), "raw version must never be echoed");
});

test("import-bulk rejects unknown top-level fields", async () => {
    const body = bulkExportBody();
    body.extra = "whatever";
    const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-unknown-fields");
});

test("import-bulk rejects a profile without routers", async () => {
    for (const routers of [undefined, [], "nope"]) {
        const body = bulkExportBody();
        if (routers === undefined) delete body.routers; else body.routers = routers;
        const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
        assert.equal(res.statusCode, 400);
        assert.equal(res.json.code, "bulk-router-profile-missing-routers");
    }
});

test("import-bulk reports per-item failures and writes nothing (all-or-nothing)", async () => {
    const before = (await readdir(routersDir)).sort();
    const body = bulkExportBody();
    // Item 1 carries a pin the catalog cannot confirm (no slash → unresolvable).
    body.routers[1].routes = [{ name: "ghost", models: ["phantom"] }];
    const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-invalid-items");
    assert.ok(Array.isArray(res.json.items) && res.json.items.length === 2);
    assert.equal(res.json.items[0].ok, true);
    assert.equal(res.json.items[0].name, "bulk-one");
    assert.equal(res.json.items[1].ok, false);
    assert.equal(res.json.items[1].name, "bulk-two");
    assert.equal(res.json.items[1].code, "pins-unconfirmed");
    assert.deepEqual((await readdir(routersDir)).sort(), before, "no router may be written when validation fails");
});

test("import-bulk rejects a secret injected inside an item without echoing it", async () => {
    const body = bulkExportBody();
    body.routers[0].token = "ghp_INJECTEDSECRET000";
    const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-invalid-items");
    assert.equal(res.json.items[0].code, "router-profile-unknown-fields");
    assert.ok(!res.body.includes("ghp_INJECTEDSECRET000"), "injected secret must never be echoed");
    // The name is only echoed when it passes isSafeRouterName.
    assert.equal(res.json.items[0].name, "bulk-one");
});

test("import-bulk never echoes an unsafe item name", async () => {
    const body = bulkExportBody();
    body.routers[1].name = "../../evil";
    const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-invalid-items");
    assert.ok(!res.body.includes("../../evil"), "unsafe name must never be echoed");
    assert.equal(res.json.items[1].name, null);
});

test("import-bulk reports a non-object item", async () => {
    const body = bulkExportBody();
    body.routers[1] = "not-an-object";
    const res = await invoke(baseCtx(), post("/routers/import-bulk", body));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "bulk-router-profile-invalid-items");
    assert.equal(res.json.items[1].ok, false);
    assert.equal(res.json.items[1].code, "bulk-router-profile-invalid");
});

test("import-bulk with a stale baseRevision answers 412 revision-conflict", async () => {
    const ctx = baseCtx();
    const first = await invoke(ctx, post("/routers/import-bulk", bulkExportBody()));
    assert.equal(first.statusCode, 200, first.body);
    const stale = await invoke(ctx, post("/routers/import-bulk", { ...bulkExportBody(), baseRevision: "0".repeat(64) }));
    assert.equal(stale.statusCode, 412);
    assert.equal(stale.json.code, "revision-conflict");
});

test("import-bulk without a token answers 403 invalid-router-token", async () => {
    const res = await invoke(baseCtx(), {
        method: "POST",
        url: "/routers/import-bulk",
        headers: {},
        body: JSON.stringify(bulkExportBody()),
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json.code, "invalid-router-token");
});

// ---------------------------------------------------------------------------
// POST /routers/import-bulk — DoS caps (issue #764)
// ---------------------------------------------------------------------------
const {
    resolveBulkImportCaps,
    DEFAULT_BULK_IMPORT_MAX_ITEMS,
    DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES,
} = await import("../server/profiles.mjs");

function withBulkCapEnv(overrides, fn) {
    const names = ["ROUTER_BULK_IMPORT_MAX_ITEMS", "ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES"];
    const saved = names.map((name) => process.env[name]);
    for (const [name, value] of Object.entries(overrides)) process.env[name] = value;
    return Promise.resolve(fn()).finally(() => {
        names.forEach((name, i) => {
            if (saved[i] === undefined) delete process.env[name];
            else process.env[name] = saved[i];
        });
    });
}

test("import-bulk caps default to 200 items / 2 MiB and reject invalid env values (issue #764)", async () => {
    await withBulkCapEnv(
        { ROUTER_BULK_IMPORT_MAX_ITEMS: "", ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES: "" },
        () => {
            delete process.env.ROUTER_BULK_IMPORT_MAX_ITEMS;
            delete process.env.ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES;
            assert.equal(DEFAULT_BULK_IMPORT_MAX_ITEMS, 200);
            assert.equal(DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES, 2 * 1024 * 1024);
            assert.deepEqual(resolveBulkImportCaps(), {
                maxItems: DEFAULT_BULK_IMPORT_MAX_ITEMS,
                maxPayloadBytes: DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES,
            });
            // Missing, garbage, zero and negative values all fall back to the
            // safe defaults — a DoS surface never disables its own guard.
            for (const bad of ["not-a-number", "0", "-5", ""]) {
                process.env.ROUTER_BULK_IMPORT_MAX_ITEMS = bad;
                process.env.ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES = bad;
                assert.deepEqual(resolveBulkImportCaps(), {
                    maxItems: 200,
                    maxPayloadBytes: 2 * 1024 * 1024,
                }, `env value "${bad}" must fall back to the defaults`);
            }
        },
    );
});

test("import-bulk accepts items up to the cap and rejects one over it, writing nothing (issue #764)", async () => {
    await withBulkCapEnv({ ROUTER_BULK_IMPORT_MAX_ITEMS: "2" }, async () => {
        const before = (await readdir(routersDir)).sort();
        // Boundary just below the cap: exactly 2 items import fine.
        const ok = await invoke(baseCtx(), post("/routers/import-bulk", bulkExportBody()));
        assert.equal(ok.statusCode, 200, ok.body);
        assert.equal(ok.json.imported, 2);
        // Over the cap: 3 items answer a curated 400 with no per-item report,
        // no echo of the rejected payload, and nothing is written.
        const tooMany = bulkExportBody();
        tooMany.routers.push({ version: 1, name: "bulk764-extra", switching: "manual", routes: [{ name: "r1", models: ["custom/execute"] }] });
        const res = await invoke(baseCtx(), post("/routers/import-bulk", tooMany));
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(res.json.code, "bulk-router-profile-too-many-items");
        assert.equal(res.json.items, undefined);
        assert.ok(!res.body.includes("bulk764-extra"), "the rejected payload must never be echoed");
        assert.deepEqual((await readdir(routersDir)).sort(), before, "an over-cap profile must not write any router");
    });
});

test("import-bulk accepts a payload exactly at the cap and rejects one byte over it (issue #764)", async () => {
    await withBulkCapEnv({ ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES: "1" }, async () => {
        const profile = {
            format: BULK_FORMAT,
            version: 1,
            exportedAt: new Date().toISOString(),
            routers: [{ version: 1, name: "bulk764-payload", switching: "manual", routes: [{ name: "r1", models: ["custom/execute"] }] }],
        };
        const wireBytes = Buffer.byteLength(JSON.stringify(profile), "utf8");
        // Boundary exactly at the cap: accepted.
        process.env.ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES = String(wireBytes);
        const ok = await invoke(baseCtx(), post("/routers/import-bulk", profile));
        assert.equal(ok.statusCode, 200, ok.body);
        assert.equal(ok.json.imported, 1);
        const before = (await readdir(routersDir)).sort();
        // One byte below the cap: curated 400, no echo, nothing written.
        process.env.ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES = String(wireBytes - 1);
        const res = await invoke(baseCtx(), post("/routers/import-bulk", profile));
        assert.equal(res.statusCode, 400, res.body);
        assert.equal(res.json.code, "bulk-router-profile-payload-too-large");
        assert.ok(!res.body.includes("bulk764-payload"), "the rejected payload must never be echoed");
        assert.deepEqual((await readdir(routersDir)).sort(), before, "an oversized payload must not write any router");
    });
});

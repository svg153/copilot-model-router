// Issue #916: routing.json import with dry-run preview and validation.
//
// Two layers:
//   1. The pure module (server/routing-import.mjs): parse/validate/preview are
//      deterministic, so every rejection code and the diff/redaction behaviour
//      are asserted without disk or HTTP.
//   2. The HTTP route (POST /routing/import) over the same mocked-handler harness
//      as server-routes.test.mjs against a throwaway COPILOT_HOME: dry-run must
//      never touch routing.json, invalid documents must answer 4xx with a stable
//      code, a confirmed apply must persist + land in the routing history, and a
//      stale baseRevision must answer the shared 412 contract.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so routing.mjs resolves ARTIFACT_DIR to a temp dir.
const home = await mkdtemp(join(tmpdir(), "model-router-916-import-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
const INITIAL_ROUTING = {
    version: 1,
    roles: { plan: { model: "custom/plan", effort: "high" } },
    subagents: { agents: {} },
};
await writeFile(routingFile, `${JSON.stringify(INITIAL_ROUTING, null, 2)}\n`);

const {
    MAX_IMPORT_TEXT_BYTES,
    parseRoutingImportInput,
    validateRoutingImportDocument,
    buildRoutingImportPreview,
    planRoutingImport,
} = await import("../server/routing-import.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");
const { createRoutingHistory } = await import("../persistence/history.mjs");

const stubCatalog = { providers: [{ id: "custom", models: [{ id: "custom/plan" }, { id: "custom/flash" }] }] };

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
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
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

const CODES = ["routing-import-too-large", "routing-import-bad-json", "routing-import-invalid", "routing-import-unknown-fields"];

function assertClientError(error, code) {
    assert.equal(error.code, code, `expected code ${code}, got ${error?.code}`);
    assert.ok(CODES.includes(code) || code === "pins-unconfirmed" || code === "profile-prompt-unsafe");
    // assert.throws validators must return truthy, not undefined.
    return true;
}

// ---------------------------------------------------------------------------
// Layer 1 — pure module: parse, validate, preview.
// ---------------------------------------------------------------------------

test("parseRoutingImportInput accepts routingText and document", () => {
    const doc = { roles: { plan: { model: "custom/plan" } } };
    assert.deepEqual(parseRoutingImportInput({ document: doc }), doc);
    assert.deepEqual(parseRoutingImportInput({ routingText: JSON.stringify(doc) }), doc);
});

test("parseRoutingImportInput rejects oversized text before parsing", () => {
    assert.throws(
        () => parseRoutingImportInput({ routingText: "x".repeat(MAX_IMPORT_TEXT_BYTES + 16) }),
        (error) => assertClientError(error, "routing-import-too-large")
    );
});

test("parseRoutingImportInput rejects unparseable text and ambiguous bodies", () => {
    assert.throws(() => parseRoutingImportInput({ routingText: "{not json" }),
        (error) => assertClientError(error, "routing-import-bad-json"));
    assert.throws(() => parseRoutingImportInput({ document: {}, routingText: "{}" }),
        (error) => assertClientError(error, "routing-import-invalid"));
    assert.throws(() => parseRoutingImportInput({}),
        (error) => assertClientError(error, "routing-import-invalid"));
});

test("validateRoutingImportDocument rejects unknown keys with the stable code", () => {
    assert.throws(() => validateRoutingImportDocument({ roles: {}, evil: 1 }),
        (error) => assertClientError(error, "routing-import-unknown-fields"));
    assert.throws(() => validateRoutingImportDocument({ roles: { noSuchRole: { model: "custom/plan" } } }),
        (error) => assertClientError(error, "routing-import-unknown-fields"));
});

test("validateRoutingImportDocument requires a roles section and a model per role", () => {
    assert.throws(() => validateRoutingImportDocument({}),
        (error) => assertClientError(error, "routing-import-invalid"));
    assert.throws(() => validateRoutingImportDocument({ roles: { plan: { effort: "high" } } }),
        (error) => assertClientError(error, "routing-import-invalid"));
});

test("validateRoutingImportDocument enforces catalog-confirmed pins (#388 reuse)", () => {
    const catalog = [{ models: [{ id: "custom/plan" }] }];
    // A bare (provider-less) id must be confirmed by the catalog; a
    // provider-prefixed id is always accepted by resolveOrNull semantics.
    assert.throws(() => validateRoutingImportDocument(
        { roles: { execute: { model: "ghost" } } }, catalog),
        (error) => assertClientError(error, "pins-unconfirmed"));
    // An empty/absent catalog is a no-op for pin validation (resolveOrNull semantics).
    assert.doesNotThrow(() => validateRoutingImportDocument(
        { roles: { execute: { model: "ghost" } } }, []));
});

test("validateRoutingImportDocument reuses the prompt-safety gate on activeRouter", () => {
    assert.throws(() => validateRoutingImportDocument({
        roles: { plan: { model: "custom/plan" } },
        activeRouter: { displayName: "line1\nline2", routes: [] },
    }), (error) => assertClientError(error, "profile-prompt-unsafe"));
    assert.doesNotThrow(() => validateRoutingImportDocument({
        roles: { plan: { model: "custom/plan" } },
        activeRouter: { displayName: "balanced-router", routes: [] },
    }));
});

test("buildRoutingImportPreview diffs roles and counts changes", () => {
    const preview = buildRoutingImportPreview(
        { roles: { plan: { model: "custom/flash" }, execute: { model: "custom/flash" } } },
        INITIAL_ROUTING
    );
    assert.ok(preview.changeCount >= 2, "plan changed + execute added");
    const paths = preview.changes.map((change) => change.path);
    assert.ok(paths.includes("roles.plan"));
    assert.ok(paths.includes("roles.execute"));
});

test("buildRoutingImportPreview reports no changes for an identical document", () => {
    // Apply persists the document verbatim (no merge), so "identical" means the
    // full document including version and subagents sections.
    const preview = buildRoutingImportPreview(
        { version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } },
        INITIAL_ROUTING
    );
    assert.equal(preview.changeCount, 0);
    assert.deepEqual(preview.changes, []);
});

test("buildRoutingImportPreview redacts secret-looking values on both sides", () => {
    const preview = buildRoutingImportPreview(
        { roles: { plan: { model: "custom/plan" } }, providerLabels: { "openai-token": "sk-super-secret" } },
        { roles: { plan: { model: "custom/plan" } }, providerLabels: { "openai-token": "sk-old-secret" } }
    );
    const serialized = JSON.stringify(preview);
    assert.ok(!serialized.includes("sk-super-secret"), "the new secret value must never reach the payload");
    assert.ok(!serialized.includes("sk-old-secret"), "the current secret value must never reach the payload");
    assert.ok(serialized.includes("[redacted]"));
});

test("planRoutingImport composes parse + validate + preview", () => {
    const { document, preview } = planRoutingImport({
        body: { routingText: JSON.stringify({ roles: { plan: { model: "custom/plan" } } }) },
        current: INITIAL_ROUTING,
    });
    assert.equal(document.roles.plan.model, "custom/plan");
    assert.ok(preview.changeCount >= 0);
});

// ---------------------------------------------------------------------------
// Layer 2 — HTTP route: dry-run is the default and persists nothing.
// ---------------------------------------------------------------------------

test("POST /routing/import dry-run (default) previews without touching routing.json", async () => {
    const before = await readFile(routingFile, "utf8");
    const res = await invoke(baseCtx().ctx, post("/routing/import", {
        routingText: JSON.stringify({ version: 1, roles: { execute: { model: "custom/flash" } } }),
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(res.json.dryRun, true);
    assert.ok(res.json.preview.changeCount >= 1, "plan pin disappears + execute appears");
    assert.match(res.json.revision, /^[0-9a-f]{16}$/);
    assert.equal(await readFile(routingFile, "utf8"), before, "the dry-run must not modify routing.json");
});

test("POST /routing/import invalid document answers 400 with the stable code and leaves disk untouched", async () => {
    const before = await readFile(routingFile, "utf8");
    const res = await invoke(baseCtx().ctx, post("/routing/import", {
        document: { roles: { plan: { model: "custom/plan" } }, evilKey: true },
    }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "routing-import-unknown-fields");
    assert.equal(await readFile(routingFile, "utf8"), before);
    assert.deepEqual(logged, [], "a curated ClientError never reaches reportUnexpected");
});

test("POST /routing/import oversized routingText answers 400 and leaves disk untouched", async () => {
    // The HTTP body cap (MAX_BODY_BYTES, http.mjs) trips BEFORE the module-level
    // MAX_IMPORT_TEXT_BYTES fence for oversized posts — both are 256 KiB and the
    // routingText travels inside the body. The module fence keeps its own code
    // (routing-import-too-large) for direct callers (asserted in layer 1).
    const before = await readFile(routingFile, "utf8");
    const res = await invoke(baseCtx().ctx, post("/routing/import", {
        routingText: "x".repeat(MAX_IMPORT_TEXT_BYTES + 16),
    }));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "body-too-large");
    assert.equal(await readFile(routingFile, "utf8"), before);
});

test("POST /routing/import apply persists, records the routing-import event and answers the new revision", async () => {
    const routingHistory = createRoutingHistory();
    const res = await invoke(baseCtx({ routingHistory }).ctx, post("/routing/import", {
        routingText: JSON.stringify({ version: 1, roles: { execute: { model: "custom/flash", effort: "low" } } }),
        dryRun: false,
        confirm: true,
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.dryRun, false);
    assert.equal(res.json.routing.roles.execute.model, "custom/flash");
    assert.match(res.json.revision, /^[0-9a-f]{16}$/);
    const onDisk = JSON.parse(await readFile(routingFile, "utf8"));
    assert.equal(onDisk.roles.execute.model, "custom/flash", "the import replaced the routing document");
    assert.ok(routingHistory.snapshot().history.some((e) => e.event === "routing-import"),
        "the landed import is recorded in the append-only history");
});

test("POST /routing/import without confirm stays a dry-run (double opt-in required)", async () => {
    const before = await readFile(routingFile, "utf8");
    const res = await invoke(baseCtx().ctx, post("/routing/import", {
        routingText: JSON.stringify({ roles: { plan: { model: "custom/plan" } } }),
        dryRun: false,
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.dryRun, true, "apply needs BOTH dryRun:false and confirm:true");
    assert.equal(await readFile(routingFile, "utf8"), before);
});

test("POST /routing/import with a stale baseRevision answers 412 and overwrites nothing", async () => {
    // Move the file on disk so the revision the caller saw is stale.
    const moved = { version: 1, roles: { plan: { model: "custom/plan" }, execute: { model: "custom/flash" } }, subagents: { agents: {} } };
    await writeFile(routingFile, `${JSON.stringify(moved, null, 2)}\n`);
    const stale = await invoke(baseCtx().ctx, { url: "/routing" });
    // Force the conflict: hand back a revision that cannot match the fresh file.
    const res = await invoke(baseCtx().ctx, post("/routing/import", {
        routingText: JSON.stringify({ roles: { plan: { model: "custom/plan" } } }),
        dryRun: false,
        confirm: true,
        baseRevision: "0000000000000000",
    }));
    assert.equal(res.statusCode, 412);
    assert.equal(res.json.code, "revision-conflict");
    assert.equal(res.json.conflict, true);
    assert.match(String(stale.json.revision), /^[0-9a-f]{16}$/);
    assert.equal(await readFile(routingFile, "utf8"), `${JSON.stringify(moved, null, 2)}\n`,
        "a conflicted apply must not overwrite the file");
});

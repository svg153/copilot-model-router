// Issue #666: end-to-end error i18n. The server ships `{ error, code }` on
// every curated ClientError (and on the request-timeout reply); the canvas maps
// the stable code to localized text via errorCodeDetail + friendlyError, with
// the raw server text as fallback so a version skew can never blank errors out.
//
// Two layers are covered:
//  1. server/routes.mjs emits the code next to the message (real dispatcher,
//     mocked req/res, throwaway COPILOT_HOME — same harness as #305).
//  2. renderer/client-actions.mjs translates known codes in both languages and
//     falls back for unknown ones (real shipped source, test-only evaluation —
//     the `new Function()` pattern is prohibited in production, see #497).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// --- server layer ------------------------------------------------------------

const home = await mkdtemp(join(tmpdir(), "model-router-666-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({ version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } })
);

const { createRequestHandler } = await import("../server/routes.mjs");

const stubCatalog = { providers: [{ id: "custom", models: [{ id: "custom/plan" }] }] };
const stubBenchmarks = { rows: [], meta: {}, source: "none" };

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

function baseCtx() {
    const entry = { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 };
    return {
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
    };
}

async function invoke(ctx, reqOpts) {
    const req = new MockReq(reqOpts);
    const res = new MockRes();
    await createRequestHandler(ctx)(req, res);
    return res;
}

const post = (url, body) => ({ method: "POST", url, headers: { "x-router-token": "testtoken" }, body: JSON.stringify(body) });

test("malformed JSON body answers 400 with error and the invalid-json-body code", async () => {
    const res = await invoke(baseCtx(), { method: "POST", url: "/routing", headers: { "x-router-token": "testtoken" }, body: "{not json" });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.error, "request body is not valid JSON");
    assert.equal(res.json.code, "invalid-json-body");
    assert.equal(res.headers["Cache-Control"], "no-store");
});

test("routers undo with no history answers 400 carrying the no-undo-snapshot code", async () => {
    const res = await invoke(baseCtx(), post("/routers/undo", {}));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.code, "no-undo-snapshot");
    assert.match(res.json.error, /deshacer/i);
});

// Issue #688: the generic 500 reply also ships its stable code so the canvas
// can localize it instead of leaking raw wire text.
test("unexpected failure during POST /routing answers 500 with the internal-error code and neutral text", async () => {
    const ctx = baseCtx();
    ctx.notifyAfterPersist = async () => { throw new Error("boom interno"); };
    // Valid routing patch (same shape as the seeded routing.json) so the write
    // succeeds and the failure lands in notifyAfterPersist → the generic 500.
    const patch = { version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } };
    const res = await invoke(ctx, post("/routing", patch));
    assert.equal(res.statusCode, 500);
    assert.equal(res.json.code, "internal-error");
    assert.equal(res.json.error, "Internal server error; check the extension log.");
    assert.equal(res.headers["Cache-Control"], "no-store");
});

// --- renderer layer ----------------------------------------------------------

const { CLIENT_ACTIONS } = await import("../renderer/routing-view.mjs");

// Same extractor shape as degraded-warning-i18n.test.mjs: grab a function body
// up to its column-0 closing brace so the test runs the real shipped code.
function topLevelFunction(source, header) {
    const start = source.indexOf(header);
    assert.notEqual(start, -1, `${header} no está en client-actions`);
    const end = source.indexOf("\n}", start);
    assert.notEqual(end, -1, `${header} no cierra al inicio de línea`);
    return source.slice(start, end + 2);
}

const errorCodeDetail = topLevelFunction(CLIENT_ACTIONS, "function errorCodeDetail(code) {");
const friendlyError = topLevelFunction(CLIENT_ACTIONS, "function friendlyError(error) {");

/** ⛔ PATRÓN PROHIBIDO EN PRODUCCIÓN (#497): `new Function()` aquí SOLO evalúa
 * el código shipped con un UI_LANG fijo para verificar code→texto localizado. */
function renderError(lang, error) {
    const factory = new Function(
        "UI_LANG",
        "error",
        `function L(es, en) { return UI_LANG === "en" ? en : es; }
         ${errorCodeDetail}
         ${friendlyError}
         return friendlyError(error);`
    );
    return factory(lang, error);
}

test("a known code renders localized text in Spanish", () => {
    const out = renderError("es", { status: 400, code: "router-not-found", serverError: "No existe el router «x»." });
    assert.ok(out.includes("Ese router no existe."), out);
    assert.ok(!out.includes("Detalle:"), "el texto crudo no debe anteponerse cuando hay código conocido");
});

test("a known code renders localized text in English (the point of #666)", () => {
    const out = renderError("en", { status: 400, code: "router-not-found", serverError: "No existe el router «x»." });
    assert.ok(out.includes("That router does not exist."), out);
    assert.ok(!out.includes("No existe el router"), "la UI EN no debe filtrar el texto ES del servidor");
});

test("an unknown code falls back to the raw server text, never blanks it", () => {
    const out = renderError("en", { status: 400, code: "someFutureCode", serverError: "texto crudo del servidor" });
    assert.ok(out.includes("texto crudo del servidor"), out);
    assert.ok(out.includes("Details:"), out);
});

test("a status error without code keeps the previous raw-detail behaviour", () => {
    const out = renderError("es", { status: 400, serverError: "mensaje viejo" });
    assert.ok(out.includes("mensaje viejo"), out);
});

// Issue #688: the 500 branch prefers the localized code text over raw detail.
test("a 500 with the internal-error code renders localized text in Spanish", () => {
    const out = renderError("es", { status: 500, code: "internal-error", serverError: "Internal server error; check the extension log." });
    assert.ok(out.includes("Error interno del servidor"), out);
    assert.ok(!out.includes("Detalle:"), "el texto crudo no debe anteponerse cuando hay código conocido");
});

test("a 500 with the internal-error code renders localized text in English", () => {
    const out = renderError("en", { status: 500, code: "internal-error", serverError: "Internal server error; check the extension log." });
    assert.ok(out.includes("Internal server error; check the extension log."), out);
});

test("a 500 without a known code keeps the previous raw-detail behaviour", () => {
    const out = renderError("es", { status: 500, serverError: "detalle crudo" });
    assert.ok(out.includes("Detalle: detalle crudo"), out);
});

test("profile-router-invalid renders localized text in both languages", () => {
    const es = renderError("es", { status: 400, code: "profile-router-invalid", serverError: "The router document failed integrity validation; import cancelled." });
    assert.ok(es.includes("import cancelado"), es);
    const en = renderError("en", { status: 400, code: "profile-router-invalid", serverError: "The router document failed integrity validation; import cancelled." });
    assert.ok(en.includes("import cancelled."), en);
});

test("profile-prompt-unsafe renders localized text in both languages (#879)", () => {
    const es = renderError("es", { status: 400, code: "profile-prompt-unsafe", serverError: "texto libre inseguro" });
    assert.ok(es.includes("inseguro para prompts"), es);
    const en = renderError("en", { status: 400, code: "profile-prompt-unsafe", serverError: "texto libre inseguro" });
    assert.ok(en.includes("prompt-unsafe content"), en);
});

// --- closed-set contract between server codes and renderer map ---------------

// Every code the server can emit must exist in the renderer map (both ways):
// a new server code without a translation silently degrades to raw text, and
// an orphan map entry hides a server code that was never wired up.

// Issue #707: SERVER_CODES is derived from the shipped source instead of being
// hand-maintained, so the gate cannot silently diverge from the server. Codes
// reach the client in exactly two shapes:
//   1. literal `code: "kebab-case"` inside the JSON reply bodies (sendJson);
//   2. the code argument of `new ClientError(message, "kebab-case")` thrown by
//      any server-reachable module (surfaced by routes.mjs as error.code). Since
//      issue #750 the constructor also accepts an optional third `items` argument
//      (bulk-import per-item report), so the code may be followed by `, <args>)`.
// Uppercase errnos in comments (e.g. `code: "ENOSPC"`) are excluded by the
// kebab-case pattern; dynamic `code: error.code` is covered via (2).
//
// Issue #723: the scan is scoped to the modules a server request can actually
// reach — server/ (the dispatcher and its helpers) plus the shared
// routing/persistence modules (root-level *.mjs such as routing-core.mjs and
// routing-persistence.mjs, plus routing/ and persistence/). renderer/, test/,
// data/, scripts/ and vendor/ are deliberately excluded: a `code: "..."`
// literal in the renderer is client-side (e.g. its own SSE handling) and must
// never force an entry in errorCodeDetail — this gate is about server-emitted
// codes only.
const CODE_LITERAL_RE = /\bcode:\s*"([a-z][a-z0-9-]*)"/g;
const CLIENT_ERROR_CODE_RE = /new ClientError\([\s\S]*?"([a-z][a-z0-9-]*)"\s*(?:,\s*[\s\S]*?)?\)/g;

const SERVER_SCAN_DIRS = ["server", "routing", "persistence"];

async function collectSourceFiles(dir, acc = []) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "test" || entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await collectSourceFiles(full, acc);
        else if (entry.name.endsWith(".mjs")) acc.push(full);
    }
    return acc;
}

// Root-level *.mjs files are the shared modules imported by the server
// (routing-core.mjs, routing-persistence.mjs, server.mjs, ...); only the
// whitelisted subdirectories below them are scanned recursively.
async function collectServerSourceFiles(rootDir, acc = []) {
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".mjs")) acc.push(join(rootDir, entry.name));
    }
    for (const entry of entries) {
        if (entry.isDirectory() && SERVER_SCAN_DIRS.includes(entry.name)) {
            await collectSourceFiles(join(rootDir, entry.name), acc);
        }
    }
    return acc;
}

async function deriveServerCodes(rootDir) {
    const codes = new Set();
    for (const file of await collectServerSourceFiles(rootDir)) {
        const source = await readFile(file, "utf8");
        for (const m of source.matchAll(CODE_LITERAL_RE)) codes.add(m[1]);
        for (const m of source.matchAll(CLIENT_ERROR_CODE_RE)) codes.add(m[1]);
    }
    return codes;
}

function assertServerErrorI18nConsistency(serverCodes, mapCodes) {
    const serverSet = serverCodes instanceof Set ? serverCodes : new Set(serverCodes);
    const mapSet = new Set(mapCodes);
    for (const code of serverSet) {
        assert.ok(mapSet.has(code), `el código del servidor «${code}» no está en el mapa errorCodeDetail`);
    }
    for (const code of mapSet) {
        assert.ok(serverSet.has(code), `«${code}» está en el mapa pero el servidor nunca lo emite`);
    }
}

const SERVER_CODES = await deriveServerCodes(fileURLToPath(new URL("..", import.meta.url)));

// Guard against a silently broken scanner: an empty or truncated derivation
// would make the consistency gate vacuously green.
test("the derivation itself finds the known codes (scanner guard)", () => {
    for (const code of ["invalid-json-body", "internal-error", "pins-unconfirmed", "undo-snapshot-corrupt"]) {
        assert.ok(SERVER_CODES.has(code), `la derivación no encontró «${code}» — el escáner se rompió`);
    }
});

test("every server-emitted code has an errorCodeDetail entry and vice versa", () => {
    const mapCodes = [...errorCodeDetail.matchAll(/case "([a-z0-9-]+)":/g)].map((m) => m[1]);
    assertServerErrorI18nConsistency(SERVER_CODES, mapCodes);
});

// Acceptance (#707): the gate must actually fail when the closed set breaks.
test("the gate fails when a map entry is removed (gate test)", () => {
    const mapCodes = [...errorCodeDetail.matchAll(/case "([a-z0-9-]+)":/g)].map((m) => m[1]);
    assert.throws(
        () => assertServerErrorI18nConsistency(SERVER_CODES, mapCodes.filter((c) => c !== "no-undo-snapshot")),
        /no está en el mapa/
    );
});

test("the gate fails when the server gains a code without a mapping (gate test)", () => {
    const mapCodes = [...errorCodeDetail.matchAll(/case "([a-z0-9-]+)":/g)].map((m) => m[1]);
    assert.throws(
        () => assertServerErrorI18nConsistency(new Set([...SERVER_CODES, "brand-new-code"]), mapCodes),
        /no está en el mapa/
    );
});

// Issue #723: the scan scope is server-side only. Acceptance: the scanned tree
// covers server/ + shared modules, and never renderer/, test/, data/, scripts/
// or vendor/ — a client-side `code: "..."` literal must not join the gate.
test("the scanned tree covers server modules and excludes client/data dirs (scope test)", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const files = await collectServerSourceFiles(root);
    assert.ok(files.length > 0, "el escáner no encontró ningún archivo");
    for (const file of files) {
        const rel = relative(root, file);
        const [top] = rel.split(/[\\/]/);
        assert.ok(
            !["renderer", "test", "data", "scripts", "vendor"].includes(top),
            `«${rel}» no debe formar parte del escáner de códigos del servidor`
        );
        assert.ok(
            top.endsWith(".mjs") || SERVER_SCAN_DIRS.includes(top),
            `«${rel}» fuera del scope esperado (server/ + routing/ + persistence/ + *.mjs raíz)`
        );
    }
});

test("a renderer code literal never enters SERVER_CODES (scope gate test)", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-router-723-"));
    try {
        await mkdir(join(root, "server"), { recursive: true });
        await mkdir(join(root, "renderer"), { recursive: true });
        await writeFile(join(root, "server.mjs"), 'sendJson(res, 500, { error: "x", code: "scoped-root-code" });');
        await writeFile(join(root, "server", "routes.mjs"), 'sendJson(res, 400, { error: "y", code: "scoped-route-code" });');
        await writeFile(join(root, "renderer", "client-sse.mjs"), 'var payload = { error: "z", code: "renderer-only-code" };');
        const codes = await deriveServerCodes(root);
        assert.ok(codes.has("scoped-root-code"), "los *.mjs raíz del servidor deben escanearse");
        assert.ok(codes.has("scoped-route-code"), "server/ debe escanearse");
        assert.ok(!codes.has("renderer-only-code"), "un literal code del renderer no debe entrar en el gate");
    } finally {
        await removeTempDir(root);
    }
});

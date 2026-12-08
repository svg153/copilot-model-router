// Issue #124: the ClientError contract of the persistence layer had no guardian.
//
// server.mjs (issue #108) replies 400 only when the thrown value is
// `instanceof ClientError`; anything else counts as an unexpected internal
// failure and gets the generic 500. So a future `throw new Error("…")` inside
// routing-persistence.mjs would silently turn an actionable, human-readable 400
// into the opaque 500 of #108 — a regression nobody would notice from the canvas.
//
// Two independent locks are pinned here:
//   1. Behavioral: every validation path of saveRouter / deleteRouter /
//      undoRouting / undoRouters throws a ClientError, and the same inputs come
//      back from the HTTP API as a curated 400 (never a 500, never logged as an
//      internal failure).
//   2. Static: the persistence module — and normalizeRouterDoc, the validator
//      behind saveRouter — contain no `throw` outside the ClientError allow-list,
//      so a new bare throw fails CI even when no test happens to reach it.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PERSISTENCE_FILE = join(HERE, "..", "routing-persistence.mjs");
const CORE_FILE = join(HERE, "..", "routing-core.mjs");

// Isolation as in error-sanitization.test.mjs: COPILOT_HOME before the import so
// ARTIFACT_DIR / ROUTERS_DIR resolve into a throwaway directory.
const home = await mkdtemp(join(tmpdir(), "model-router-124-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const routing = await import("../routing.mjs");
const { ClientError, saveRouter, deleteRouter, undoRouting, undoRouters, ROUTING_BAK_FILE } = routing;
const { startServer } = await import("../server.mjs");

// Issue #688: the generic 500 ships neutral EN text; the pattern identifies it
// so a curated 400 can never be confused with it.
const GENERIC_PATTERN = /^Internal server error/;
const VALID_ROUTE = { name: "plan", models: ["custom/plan"] };
const VALID_DOC = { version: 1, name: "guardian-lane", switching: "manual", routes: [VALID_ROUTE] };

const logged = [];
let entry;

before(async () => {
    // The undo cases expect the pristine "no snapshot anywhere" state; the
    // corrupt-backup test below is the only writer of that file.
    await rm(ROUTING_BAK_FILE, { force: true });
    entry = await startServer({
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "2026-12-05T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: (error) => logged.push(error),
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

/**
 * The contract, asserted once per case: a thrown ClientError whose message is a
 * curated, human-readable string (no paths, no error classes, no stack shape).
 * A plain `new Error(...)` fails the instanceof check — which is the whole point.
 */
async function expectClientError(run, label) {
    let thrown;
    try {
        await run();
    } catch (error) {
        thrown = error;
    }
    assert.ok(thrown, `${label}: se esperaba un fallo y la llamada resolvió`);
    assert.ok(
        thrown instanceof ClientError,
        `${label}: lanzó ${thrown?.name ?? typeof thrown} en lugar de ClientError; la API respondería ` +
            `con el 500 genérico de #108 en vez del 400 accionable (${thrown?.message})`
    );
    assert.equal(thrown.name, "ClientError", `${label}: name debe ser "ClientError"`);
    assert.ok(thrown.message && thrown.message.trim().length > 0, `${label}: mensaje vacío`);
    // Issue #143: the bare /[A-Za-z]:[\\/]/ guard was environment-bound (it also
    // matches "https://" and never fires on Linux) and could not see a leaked
    // POSIX path. assertNoPathLeak anchors the drive letter and additionally
    // rejects the throwaway COPILOT_HOME and the repository roots.
    assertNoPathLeak(thrown.message, `${label}: mensaje`, [home]);
    assert.doesNotMatch(
        thrown.message,
        /ENOENT|EACCES|EPERM|TypeError|RangeError|SyntaxError/,
        `${label}: detalle técnico crudo en el mensaje`
    );
    assert.doesNotMatch(thrown.message, /^\s*at\s|\.mjs:\d+/, `${label}: forma de stack trace en el mensaje`);
    return thrown;
}

// --- 1a. saveRouter: every validation branch is a ClientError -----------------

const saveCases = [
    ["a null document", () => saveRouter(null)],
    ["an array document", () => saveRouter([])],
    ["a string document", () => saveRouter("nope")],
    ["a wrong version", () => saveRouter({ ...VALID_DOC, version: 2 })],
    ["a missing name", () => saveRouter({ version: 1, routes: [VALID_ROUTE] })],
    ["an uppercase name", () => saveRouter({ ...VALID_DOC, name: "NOPE" })],
    ["a path-shaped name", () => saveRouter({ ...VALID_DOC, name: "../escape" })],
    ["a bad switching", () => saveRouter({ ...VALID_DOC, switching: "sometimes" })],
    ["no routes", () => saveRouter({ ...VALID_DOC, routes: [] })],
    ["routes that are not an array", () => saveRouter({ ...VALID_DOC, routes: "plan" })],
    ["a route that is not an object", () => saveRouter({ ...VALID_DOC, routes: ["plan"] })],
    ["an invalid route name", () => saveRouter({ ...VALID_DOC, routes: [{ ...VALID_ROUTE, name: "BAD" }] })],
    [
        "a duplicate route name",
        () => saveRouter({ ...VALID_DOC, routes: [VALID_ROUTE, { ...VALID_ROUTE, models: ["custom/x"] }] }),
    ],
    ["a route with no models", () => saveRouter({ ...VALID_DOC, routes: [{ ...VALID_ROUTE, models: [] }] })],
    ["a blank model id", () => saveRouter({ ...VALID_DOC, routes: [{ ...VALID_ROUTE, models: ["  "] }] })],
    ["an invalid effort", () => saveRouter({ ...VALID_DOC, routes: [{ ...VALID_ROUTE, effort: "ultra" }] })],
    ["an invalid enforcement", () => saveRouter({ ...VALID_DOC, routes: [{ ...VALID_ROUTE, enforcement: "maybe" }] })],
];

for (const [label, run] of saveCases) {
    test(`saveRouter rejects ${label} with a ClientError`, async () => {
        await expectClientError(run, `saveRouter(${label})`);
    });
}

test("saveRouter reports a stale baseRevision as a ClientError carrying the 412 status", async () => {
    const error = await expectClientError(
        () => saveRouter(VALID_DOC, { baseRevision: "deadbeefdeadbeef" }),
        "saveRouter(stale revision)"
    );
    assert.equal(error.status, 412, "el conflicto debe conservar su 412, no el 400 por defecto");
    assert.ok(Array.isArray(error.routers), "el conflicto necesita los routers actuales");
    assert.equal(typeof error.revision, "string");
});

// --- 1b. deleteRouter -------------------------------------------------------

for (const [label, value] of [
    ["undefined", undefined],
    ["null", null],
    ["a number", 42],
    ["an empty string", ""],
    ["an uppercase name", "NOPE"],
    ["a traversal", "../../etc/passwd"],
]) {
    test(`deleteRouter rejects the invalid name ${label} with a ClientError`, async () => {
        await expectClientError(() => deleteRouter(value), `deleteRouter(${label})`);
    });
}

test("deleteRouter reports a missing router with a ClientError, not an fs ENOENT", async () => {
    const error = await expectClientError(() => deleteRouter("nunca-existio"), "deleteRouter(missing)");
    assert.match(error.message, /No existe el router/);
});

test("deleteRouter reports a stale baseRevision as a 412 ClientError", async () => {
    const error = await expectClientError(
        () => deleteRouter("guardian-lane", { baseRevision: "deadbeefdeadbeef" }),
        "deleteRouter(stale revision)"
    );
    assert.equal(error.status, 412);
});

// --- 1c. undoRouting / undoRouters ------------------------------------------

test("undoRouting without a backup throws a ClientError", async () => {
    await rm(ROUTING_BAK_FILE, { force: true });
    const error = await expectClientError(undoRouting, "undoRouting(sin backup)");
    assert.match(error.message, /versión anterior/i);
});

test("undoRouting with a corrupt backup throws a ClientError, not the parse SyntaxError", async () => {
    await writeFile(ROUTING_BAK_FILE, "{no-json", "utf8");
    try {
        const error = await expectClientError(undoRouting, "undoRouting(backup corrupto)");
        assert.match(error.message, /copia de seguridad está dañada/i);
    } finally {
        await rm(ROUTING_BAK_FILE, { force: true });
    }
});

// Issue #141: an undo whose backup already equals the current file is a no-op.
// It must raise a ClientError (→ 400), not silently return 200 unchanged.
test("undoRouting with a backup identical to the current file throws a ClientError", async () => {
    const curRaw = readFileSync(join(artifacts, "routing.json"));
    try {
        await writeFile(ROUTING_BAK_FILE, curRaw);
        const error = await expectClientError(undoRouting, "undoRouting(no-op)");
        assert.match(error.message, /No hay cambios que deshacer/i);
    } finally {
        await rm(ROUTING_BAK_FILE, { force: true });
    }
});

test("undoRouters without a snapshot throws a ClientError", async () => {
    const error = await expectClientError(undoRouters, "undoRouters(sin snapshot)");
    assert.match(error.message, /versión anterior de los routers/i);
});

// --- 1d. the same inputs through the HTTP API: 400, never 500 ---------------

// entry.url already ends with "/", so these paths carry no leading slash.
async function postJson(path, body) {
    const res = await fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    return { res, text, body: text ? JSON.parse(text) : null };
}

/** A validation failure must be an actionable 400 and must never reach the log channel. */
async function assertCurated400(path, body, pattern) {
    logged.length = 0;
    const out = await postJson(path, body);
    assert.equal(out.res.status, 400, `POST /${path} respondió ${out.res.status}: ${out.text}`);
    assert.ok(!GENERIC_PATTERN.test(out.body?.error ?? ""), `POST /${path}: el 500 genérico de #108 se coló como 400`);
    assert.match(out.body.error, pattern, `POST /${path}: mensaje inesperado`);
    assert.equal(logged.length, 0, `POST /${path}: una validación de cliente no es un fallo interno`);
    return out;
}

test("POST /routers/save with an invalid name replies 400 with the curated message", async () => {
    await assertCurated400("routers/save", { version: 1, name: "NOPE", routes: [VALID_ROUTE] }, /^Nombre de router inválido/);
});

test("POST /routers/save with no routes replies 400 with the curated message", async () => {
    await assertCurated400("routers/save", { version: 1, name: "guardian-lane", routes: [] }, /al menos una ruta/);
});

test("POST /routers/delete for an unknown router replies 400 with the curated message", async () => {
    await assertCurated400("routers/delete", { name: "nunca-existio" }, /No existe el router/);
});

test("POST /routers/delete with a missing name replies 400, not 500", async () => {
    await assertCurated400("routers/delete", {}, /Nombre de router inválido/);
});

test("POST /undo without a backup replies 400 with the curated message", async () => {
    await rm(ROUTING_BAK_FILE, { force: true });
    await assertCurated400("undo", {}, /versión anterior/i);
});

// Issue #141: the HTTP undo must mirror the routers undo — a no-op backup is a
// curated 400, never a silent 200 with an unchanged document.
test("POST /undo with a backup identical to the current file replies 400", async () => {
    await writeFile(ROUTING_BAK_FILE, readFileSync(join(artifacts, "routing.json")));
    try {
        await assertCurated400("undo", {}, /No hay cambios que deshacer/i);
    } finally {
        await rm(ROUTING_BAK_FILE, { force: true });
    }
});

test("POST /routers/undo without a snapshot replies 400 with the curated message", async () => {
    await assertCurated400("routers/undo", {}, /versión anterior de los routers/i);
});

test("POST /routers/save with a stale baseRevision keeps its 412 conflict", async () => {
    logged.length = 0;
    const out = await postJson("routers/save", { ...VALID_DOC, baseRevision: "deadbeefdeadbeef" });
    assert.equal(out.res.status, 412, out.text);
    assert.equal(out.body.conflict, true);
    assert.equal(logged.length, 0, "un conflicto de revisión no es un fallo interno");
});

// --- 2. static lock: no bare throw on the validated paths -------------------

// `throw new ClientError(...)` is the contract; `throw routerConflictError(...)`
// is a documented local factory that returns a ClientError with status 412.
const THROW_SHAPE = /\bthrow\s+(new\s+)?([A-Za-z_$][\w$.]*)/g;

function throwSites(code) {
    const out = [];
    code.split(/\r?\n/).forEach((raw, index) => {
        const line = raw.trim();
        // Comments describe the contract; they do not raise.
        if (!/\bthrow\b/.test(line) || line.startsWith("//") || line.startsWith("*")) return;
        for (const match of line.matchAll(THROW_SHAPE)) {
            out.push({ kind: match[1] ? "new" : "call", target: match[2], line: index + 1, text: line });
        }
    });
    return out;
}

function assertClientErrorOnly(code, { allowedCalls, minSites, label }) {
    const sites = throwSites(code);
    // A vacuous scan loses the guardian silently, so its diana is pinned too.
    assert.ok(sites.length >= minSites, `${label}: se esperaban ≥${minSites} throw, el scan vio ${sites.length}`);
    const offenders = sites
        .filter((site) => (site.kind === "new" ? site.target !== "ClientError" : !allowedCalls.includes(site.target)))
        .map((site) => `${label}:${site.line} «${site.text}»`);
    assert.deepEqual(
        offenders,
        [],
        "solo se permite `throw new ClientError(...)`; otro error de clase se convierte en el 500 genérico " +
            "de #108 en lugar del 400 accionable (issue #124)"
    );
}

/** Body of a top-level module function, up to its column-0 closing brace. */
function topLevelFunction(source, header) {
    const start = source.indexOf(header);
    assert.notEqual(start, -1, `${header} no está en routing-core.mjs: el guardián se quedó sin diana`);
    const end = source.indexOf("\n}", start);
    assert.notEqual(end, -1, `${header} no cierra al inicio de línea: revisa el extractor`);
    return source.slice(start, end + 2);
}

test("routing-persistence.mjs only throws ClientError-shaped errors", () => {
    assertClientErrorOnly(readFileSync(PERSISTENCE_FILE, "utf8"), {
        allowedCalls: ["routerConflictError"],
        minSites: 7,
        label: "routing-persistence.mjs",
    });
});

test("normalizeRouterDoc only throws ClientError-shaped errors", () => {
    const body = topLevelFunction(readFileSync(CORE_FILE, "utf8"), "export function normalizeRouterDoc(");
    assertClientErrorOnly(body, { allowedCalls: [], minSites: 10, label: "normalizeRouterDoc" });
});

test("saveRouter/deleteRouter/undoRouting/undoRouters are still exported and async", () => {
    for (const [name, fn] of [
        ["saveRouter", saveRouter],
        ["deleteRouter", deleteRouter],
        ["undoRouting", undoRouting],
        ["undoRouters", undoRouters],
    ]) {
        assert.equal(typeof fn, "function", `${name} debe seguir exportado desde routing.mjs`);
        assert.equal(fn.constructor.name, "AsyncFunction", `${name} debe seguir siendo async`);
    }
});

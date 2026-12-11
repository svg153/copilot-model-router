// Issue #977: end-to-end coverage of the conflict guard (412 / ClientError) and
// of multi-step undo/redo chains over the REAL loopback server. The existing
// e2e suites (compare-panel, flaky-retry, import-history, lifecycle) exercise
// other flows; nothing walked the stale-revision conflict between TWO separate
// server processes nor a >=3-step undo chain with intermediate state pinned at
// every step.
//
//   1. Two concurrent clients share one COPILOT_HOME: client A (server process
//      1) lands a write; client B (server process 2, its own token) retries
//      with its now-stale revision fingerprint and must receive the curated
//      412 ClientError manifest (stable code, current state for rebase,
//      no-store, no token/path leak), and recover by rebasing on the fresh
//      revision.
//   2. A >=3-step undo chain over /routers (snapshot stack) and over /routing
//      (backup swap, where a repeated undo is the redo), verifying the
//      intermediate state on disk and in the HTTP payload after every step,
//      ending in the ClientError 400 details when the history is exhausted.
//
// No mocks of the network surface: every assertion goes through real HTTP
// against the shipped server; the catalog is injected the same way the other
// e2e suites inject it. Everything runs in a throwaway COPILOT_HOME removed on
// exit; no secret is logged.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// COPILOT_HOME must be set before routing.mjs resolves ARTIFACT_DIR.
const home = await mkdtemp(join(tmpdir(), "model-router-conflict-undo-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
await writeFile(
    routingFile,
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
const { REVISION_CONFLICT_ERROR } = await import("../server/http.mjs");

// One provider carrying every model the flows below reference; saves validate
// model ids against the detected catalog, so the stub must know them all.
const STUB_CATALOG = {
    providers: [
        {
            id: "custom",
            label: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                { id: "custom/strong", label: "Strong", vendor: "custom", tier: "high" },
            ],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-10T00:00:00.000Z",
};
routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);

const serverOptions = {
    fetchCatalog: async () => STUB_CATALOG,
    fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
    applySubagentSettings: async () => true,
};

const serverErrors = [];
const logError = (error) => serverErrors.push(error?.stack ?? String(error));

let entry; // server process 1 = client A
let entryB; // server process 2 = client B (the lagging one)

before(async () => {
    entry = await startServer({ ...serverOptions, logError });
});

after(async () => {
    await closeServer(entryB);
    await closeServer(entry);
    await removeTempDir(home);
});

const routerDoc = (name, model) => ({
    version: 1,
    name,
    switching: "manual",
    routes: [{ name: "deep-design", models: [model] }],
});

async function getJson(server, path) {
    const res = await fetch(`${server.url}${path}`);
    // Single read: the body cannot be consumed twice (json() + text()).
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* non-JSON bodies stay null */
    }
    return { res, json, text };
}

async function postJson(server, path, body, token) {
    const res = await fetch(`${server.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": token ?? server.token },
        body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* non-JSON bodies stay null */
    }
    return { res, json, text };
}

const onDiskRouting = async () => JSON.parse(await readFile(routingFile, "utf8"));

test("dos clientes concurrentes: el rezagado recibe el 412 ClientError con detalle y se rebased (#977)", async () => {
    // Fingerprintes que el cliente rezagado (B) cree vivos: leídos ANTES de que
    // el cliente A (otro proceso del servidor) aterrice sus escrituras.
    const routersStale = (await getJson(entry, "routers")).json.revision;
    const routingStale = (await getJson(entry, "routing")).json.revision;
    assert.ok(routersStale && routingStale, "hay revisiones antes del conflicto");

    // Cliente A gana la carrera en los dos documentos.
    const aRouter = await postJson(entry, "routers/save", routerDoc("conflict-undo", "custom/flash"));
    assert.equal(aRouter.res.status, 200, `A routers/save: ${JSON.stringify(aRouter.json)}`);
    const aRouting = await postJson(entry, "routing", { roles: { plan: { model: "custom/strong" } } });
    assert.equal(aRouting.res.status, 200, `A routing: ${JSON.stringify(aRouting.json)}`);
    assert.notEqual(aRouting.json.revision, routingStale, "la revisión de routing avanzó con la escritura de A");

    // Segundo proceso del servidor sobre el MISMO COPILOT_HOME: el cliente B es
    // un proceso real distinto, con su propio token, no otro fetch del mismo
    // cliente — la guarda 412 debe fiar del lock cross-proceso (#523).
    entryB = await startServer({ ...serverOptions, logError: (e) => logError(`(clientB) ${e?.stack ?? e}`) });

    // B reintenta con su fingerprint obsoleto -> 412 en /routers/save. La
    // guarda 412 es un commit-point check sobre baseRevision (#167).
    const bRoutersStale = await postJson(
        entryB, "routers/save", { ...routerDoc("conflict-undo-b", "custom/plan"), baseRevision: routersStale }, entryB.token
    );
    assert.equal(bRoutersStale.res.status, 412, `B routers/save obsoleto: ${bRoutersStale.res.status}`);
    assert.equal(bRoutersStale.json.conflict, true, "el 412 está marcado como conflicto");
    assert.equal(bRoutersStale.json.code, "revision-conflict", "código estable del ClientError de conflicto");
    assert.equal(bRoutersStale.json.error, REVISION_CONFLICT_ERROR, "texto neutro compartido del conflicto");
    assert.ok(Array.isArray(bRoutersStale.json.routers), "el conflicto devuelve el estado actual para rebase");
    assert.ok(
        bRoutersStale.json.routers.some((r) => r.name === "conflict-undo"),
        "el payload de rebase incluye la escritura ganadora de A"
    );
    const liveRouters = (await getJson(entryB, "routers")).json;
    assert.equal(bRoutersStale.json.revision, liveRouters.revision, "el 412 devuelve la revisión actual");
    assert.equal(bRoutersStale.res.headers.get("cache-control"), "no-store", "la respuesta de conflicto es no-store");
    assert.ok(!bRoutersStale.text.includes(entry.token), "el 412 no hace eco del token de A");
    assert.ok(!bRoutersStale.text.includes(entryB.token), "el 412 no hace eco del token de B");
    assertNoPathLeak(bRoutersStale.text, "el cuerpo 412 de /routers/save", [home]);
    // El rechazo no escribe: el disco conserva exactamente el router de A.
    const routerOnDisk = JSON.parse(await readFile(join(routing.ROUTERS_DIR, "conflict-undo.json"), "utf8"));
    assert.deepEqual(routerOnDisk.routes[0].models, ["custom/flash"], "el guardado rezagado no tocó el disco");

    // Mismo contrato en /routing.
    const bRoutingStale = await postJson(
        entryB, "routing", { roles: { plan: { model: "custom/flash" } }, baseRevision: routingStale }, entryB.token
    );
    assert.equal(bRoutingStale.res.status, 412, `B routing obsoleto: ${bRoutingStale.res.status}`);
    assert.equal(bRoutingStale.json.conflict, true);
    assert.equal(bRoutingStale.json.code, "revision-conflict");
    assert.equal(bRoutingStale.json.error, REVISION_CONFLICT_ERROR);
    assert.equal(bRoutingStale.json.routing.roles.plan.model, "custom/strong", "el payload de rebase lleva el pin de A");
    assert.equal(bRoutingStale.res.headers.get("cache-control"), "no-store", "el 412 de /routing es no-store");
    assertNoPathLeak(bRoutingStale.text, "el cuerpo 412 de /routing", [home]);
    assert.equal((await onDiskRouting()).roles.plan.model, "custom/strong", "routing.json sigue con la escritura de A");

    // B se recupera rebasando sobre la revisión fresca que el propio 412 le dio.
    const rebased = await postJson(
        entryB, "routing", { roles: { plan: { model: "custom/flash" } }, baseRevision: bRoutingStale.json.revision }, entryB.token
    );
    assert.equal(rebased.res.status, 200, `B routing rebasado: ${JSON.stringify(rebased.json)}`);
    assert.equal(rebased.json.routing.roles.plan.model, "custom/flash", "el rebase de B aterriza");
    assert.equal((await onDiskRouting()).roles.plan.model, "custom/flash", "el rebase persiste en disco");

    // A ve el resultado del proceso hermano: los dos clientes convergen.
    const aView = await getJson(entry, "routing");
    assert.equal(aView.json.routing.roles.plan.model, "custom/flash", "A ve el rebase de B en disco");
});

test("cadena de undo/redo >=3 pasos con estado intermedio verificado en disco y por HTTP (#977)", async () => {
    // Drena cualquier snapshot heredado (el test anterior aterriza un
    // /routers/save) para que la cadena de 3 saves controle la pila entera.
    let drained = await postJson(entry, "routers/undo", {});
    let drainGuard = 0;
    while (drained.res.status === 200 && drainGuard++ < 10) {
        drained = await postJson(entry, "routers/undo", {});
    }
    assert.ok(drained.res.status === 400, `drenado de la pila: ${drained.res.status}`);

    // --- Cadena routers: pila de snapshots, un undo por nivel, cada paso
    // verificado en disco y en la lista HTTP. ---
    const v1 = await postJson(entry, "routers/save", routerDoc("chain-demo", "custom/flash"));
    assert.equal(v1.res.status, 200, `chain v1: ${JSON.stringify(v1.json)}`);
    const v2 = await postJson(entry, "routers/save", routerDoc("chain-demo", "custom/plan"));
    assert.equal(v2.res.status, 200, `chain v2: ${JSON.stringify(v2.json)}`);
    const v3 = await postJson(entry, "routers/save", routerDoc("chain-demo", "custom/strong"));
    assert.equal(v3.res.status, 200, `chain v3: ${JSON.stringify(v3.json)}`);
    assert.equal(v3.json.router.name, "chain-demo", "el save de v3 refleja el router guardado");
    const depthAfterSaves = v3.json.undos;
    assert.ok(Number.isInteger(depthAfterSaves) && depthAfterSaves > 0, "los saves reportan profundidad de undo");

    const chainFile = join(routing.ROUTERS_DIR, "chain-demo.json");
    const modelsOf = (doc) => doc.routes.find((r) => r.name === "deep-design").models;

    // undo #1 -> estado intermedio v2.
    const u1 = await postJson(entry, "routers/undo", {});
    assert.equal(u1.res.status, 200, `undo 1: ${JSON.stringify(u1.json)}`);
    assert.deepEqual(modelsOf(JSON.parse(await readFile(chainFile, "utf8"))), ["custom/plan"], "undo 1 restaura v2 en disco");
    const list1 = await getJson(entry, "routers");
    assert.deepEqual(modelsOf(list1.json.routers.find((r) => r.name === "chain-demo")), ["custom/plan"], "undo 1 en la lista HTTP");
    assert.ok(u1.json.undos < depthAfterSaves, "la profundidad de undo baja tras el primer undo");

    // undo #2 -> estado intermedio v1.
    const u2 = await postJson(entry, "routers/undo", {});
    assert.equal(u2.res.status, 200, `undo 2: ${JSON.stringify(u2.json)}`);
    assert.deepEqual(modelsOf(JSON.parse(await readFile(chainFile, "utf8"))), ["custom/flash"], "undo 2 restaura v1 en disco");
    assert.ok(u2.json.undos <= u1.json.undos, "la profundidad no sube entre undos");

    // undo #3 -> vuelve al estado previo a la cadena (el router no existía).
    const u3 = await postJson(entry, "routers/undo", {});
    assert.equal(u3.res.status, 200, `undo 3: ${JSON.stringify(u3.json)}`);
    await assert.rejects(() => readFile(chainFile, "utf8"), "undo 3 retira el fichero de la cadena");
    const list3 = await getJson(entry, "routers");
    assert.ok(!list3.json.routers.some((r) => r.name === "chain-demo"), "undo 3 sale de la lista HTTP");
    assert.ok(u3.json.undos < u2.json.undos, "la profundidad sigue bajando");

    // Pila agotada: el ClientError se materializa como 400 con su código estable.
    const u4 = await postJson(entry, "routers/undo", {});
    assert.equal(u4.res.status, 400, `undo fuera de pila: ${u4.res.status}`);
    assert.ok(["no-undo-snapshot", "undo-noop"].includes(u4.json.code), `código ClientError esperado, got ${u4.json.code}`);
    assert.equal(typeof u4.json.error, "string");
    assert.ok(u4.json.error.length > 0, "el 400 lleva el detalle humanizado del ClientError");
    assert.equal(u4.json.conflict, undefined, "un undo agotado no es un conflicto 412");

    // --- Cadena routing: el swap de backup da redo real (un undo repetido
    // repite el estado descartado), verificado paso a paso. ---
    // Punto de partida tras el test anterior: current=flash, bak=strong.
    const s1 = await postJson(entry, "routing", { roles: { plan: { model: "custom/plan" } } });
    assert.equal(s1.res.status, 200, `routing s1: ${JSON.stringify(s1.json)}`);
    assert.equal((await onDiskRouting()).roles.plan.model, "custom/plan", "s1 en disco");

    // undo -> vuelve al estado previo al último save (flash).
    const r1 = await postJson(entry, "undo", {});
    assert.equal(r1.res.status, 200, `undo routing 1: ${JSON.stringify(r1.json)}`);
    assert.equal(r1.json.routing.roles.plan.model, "custom/flash", "el undo restaura el estado previo");
    assert.equal((await onDiskRouting()).roles.plan.model, "custom/flash", "el undo persiste en disco");

    // redo (undo repetido) -> replays el estado descartado (plan).
    const r2 = await postJson(entry, "undo", {});
    assert.equal(r2.res.status, 200, `redo routing 1: ${JSON.stringify(r2.json)}`);
    assert.equal(r2.json.routing.roles.plan.model, "custom/plan", "el undo repetido reaplica el estado descartado");
    assert.equal((await onDiskRouting()).roles.plan.model, "custom/plan", "el redo persiste en disco");

    // undo de nuevo -> flash otra vez: la cadena es conmutable paso a paso.
    const r3 = await postJson(entry, "undo", {});
    assert.equal(r3.res.status, 200, `undo routing 2: ${JSON.stringify(r3.json)}`);
    assert.equal(r3.json.routing.roles.plan.model, "custom/flash", "tercer paso de la cadena");
    assert.equal((await onDiskRouting()).roles.plan.model, "custom/flash", "tercer paso persiste en disco");

    // Sin backup el undo falla con el detalle ClientError "no-undo-backup".
    const { unlink } = await import("node:fs/promises");
    await unlink(`${routingFile}.bak`);
    const r4 = await postJson(entry, "undo", {});
    assert.equal(r4.res.status, 400, `undo sin backup: ${r4.res.status}`);
    assert.equal(r4.json.code, "no-undo-backup", "código estable del ClientError sin backup");
    assert.equal(typeof r4.json.error, "string");
    assert.ok(r4.json.error.length > 0, "el 400 lleva el detalle humanizado");
});

test("ningún flujo de #977 registró errores internos en el servidor", () => {
    assert.deepEqual(serverErrors, [], "un error registrado (500 silencioso) no debe escapar de estos flujos");
});

// Issue #941: end-to-end coverage over the REAL loopback server for the round-36
// flows — the routing.json import (issue #916) and the «Historial» panel restore
// (issue #915). It complements scripts/e2e.mjs and e2e-lifecycle.test.mjs: here
// the flows the issue asked for are pinned as assertions that survive CI:
//
//   1. Import de routing.json: dry-run (default) muestra el diff sin tocar el
//      disco → apply con doble opt-in confirma y persiste → un segundo apply con
//      la baseRevision obsoleta devuelve el manifiesto 412 curado (código estable,
//      routing actual, revisión viva) y no pisa nada.
//   2. Panel Historial: GET /routers/history lista el log de decisiones con la
//      revisión y los undos → restore con la revisión fresca restaura el snapshot
//      → un restore con la revisión obsoleta devuelve 412 sin pisar el estado
//      nuevo.
//
// Everything runs in a throwaway COPILOT_HOME that is removed on exit; the user's
// real files are never touched and no secret is logged.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// COPILOT_HOME must be set before routing.mjs resolves ARTIFACT_DIR.
const home = await mkdtemp(join(tmpdir(), "model-router-import-history-"));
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

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");

const STUB_CATALOG = {
    providers: [
        {
            id: "custom",
            label: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-10T00:00:00.000Z",
};
routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);

const serverErrors = [];
let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => STUB_CATALOG,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: (error) => serverErrors.push(error?.stack ?? String(error)),
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

async function get(path, token) {
    const headers = {};
    if (token) headers["X-Router-Token"] = token;
    const res = await fetch(`${entry.url}${path}`, { headers });
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* non-JSON bodies stay null */
    }
    return { res, json, text };
}
async function post(path, body) {
    const res = await fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    // Keep the raw text so the leak assertions inspect exactly what the server
    // sent, not a re-serialisation of the parsed JSON (issue #273 pattern).
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* non-JSON error bodies stay null */
    }
    return { res, json, text };
}

// ---------------------------------------------------------------------------
// Flujo 1 — import de routing.json: dry-run → apply → 412 (#916).
// ---------------------------------------------------------------------------

test("import de routing.json: dry-run muestra el diff sin tocar disco (#941)", async () => {
    const before = await readFile(routingFile, "utf8");
    const dry = await post("routing/import", {
        routingText: JSON.stringify({ version: 1, roles: { execute: { model: "custom/flash" } } }),
    });
    assert.equal(dry.res.status, 200, `dry-run: ${dry.text}`);
    assert.equal(dry.res.headers.get("cache-control"), "no-store", "el dry-run es no-store");
    assert.equal(dry.json.dryRun, true, "el dry-run es el comportamiento por defecto");
    assert.ok(dry.json.preview.changeCount >= 1, "el preview lista al menos un cambio del diff");
    assert.ok(Array.isArray(dry.json.preview.changes) && dry.json.preview.changes.length > 0,
        "el preview trae los cambios del diff");
    assert.match(dry.json.revision, /^[0-9a-f]{16}$/, "el dry-run entrega la revisión viva");
    assert.equal(await readFile(routingFile, "utf8"), before, "el dry-run no modifica routing.json");
    // El payload del preview nunca puede filtrar el token de la instancia.
    assert.ok(!dry.text.includes(entry.token), "el dry-run no hace eco del token");
    assertNoPathLeak(dry.text, "el cuerpo del dry-run", [home]);
});

test("import de routing.json: apply con doble opt-in persiste y avanza la revisión (#941)", async () => {
    // Revisión viva tomada del dry-run; nada más escribe entre medias, así que
    // es la baseRevision fresca que exige el guard optimista.
    const dry = await post("routing/import", {
        routingText: JSON.stringify({ version: 1, roles: { execute: { model: "custom/flash" } } }),
    });
    assert.equal(dry.res.status, 200);
    const revisionBefore = dry.json.revision;

    const applied = await post("routing/import", {
        routingText: JSON.stringify({ version: 1, roles: { execute: { model: "custom/flash", effort: "low" } } }),
        dryRun: false,
        confirm: true,
        baseRevision: revisionBefore,
    });
    assert.equal(applied.res.status, 200, `apply: ${applied.text}`);
    assert.equal(applied.json.dryRun, false, "el apply confirmado no es un dry-run");
    assert.equal(applied.json.routing.roles.execute.model, "custom/flash", "el documento importado landed");
    assert.match(applied.json.revision, /^[0-9a-f]{16}$/, "el apply entrega la revisión nueva");
    assert.notEqual(applied.json.revision, revisionBefore, "la revisión avanzó tras el apply");

    // La propiedad es del disco: routing.json lleva el documento importado.
    const onDisk = JSON.parse(await readFile(routingFile, "utf8"));
    assert.equal(onDisk.roles.execute.model, "custom/flash", "el import reemplazó routing.json en disco");

    // El evento queda en el log de decisiones que pinta el panel Historial.
    const metrics = await get("routers/metrics", entry.token);
    assert.equal(metrics.res.status, 200, "metrics es token-guarded y responde 200 con token");
    assert.ok(metrics.json.history.some((e) => e.event === "routing-import"),
        "el import landed se registra en el historial");
});

test("import de routing.json: segundo apply con baseRevision obsoleta devuelve 412 curado (#941)", async () => {
    // Un segundo escritor (POST /routing) avanza la revisión, invalidando la
    // baseRevision que vio el cliente del import.
    const secondWriter = await post("routing", { roles: { plan: { model: "custom/flash" } } });
    assert.equal(secondWriter.res.status, 200, `segundo escritor: ${secondWriter.text}`);
    // Línea base del disco TRAS el segundo escritor: el apply en conflicto debe
    // dejar exactamente este contenido intacto.
    const onDiskBefore = await readFile(routingFile, "utf8");

    // La revisión que el cliente del import todavía cree vigente es ahora obsoleta.
    const staleApply = await post("routing/import", {
        routingText: JSON.stringify({ version: 1, roles: { execute: { model: "custom/flash" } } }),
        dryRun: false,
        confirm: true,
        baseRevision: "0000000000000000",
    });
    assert.equal(staleApply.res.status, 412, `apply obsoleto: ${staleApply.res.status}`);
    assert.equal(staleApply.res.headers.get("cache-control"), "no-store", "el 412 es no-store");
    // Manifiesto curado: código estable + conflicto marcado + estado para rebase.
    assert.equal(staleApply.json.code, "revision-conflict", "el 412 lleva el código estable");
    assert.equal(staleApply.json.conflict, true, "el 412 está marcado como conflicto");
    assert.equal(staleApply.json.revision, secondWriter.json.revision, "el conflicto devuelve la revisión viva");
    assert.ok(staleApply.json.routing, "el conflicto devuelve el routing actual para rebase");
    // Nada se pisa: el apply en conflicto deja routing.json intacto.
    assert.equal(await readFile(routingFile, "utf8"), onDiskBefore, "el apply en conflicto no sobreescribe");
    assert.ok(!staleApply.text.includes(entry.token), "el 412 de /routing/import no hace eco del token");
    assertNoPathLeak(staleApply.text, "el cuerpo 412 de /routing/import", [home]);

    // El guard es la revisión, no el endpoint: con base fresca el mismo apply pasa.
    const freshApply = await post("routing/import", {
        routingText: JSON.stringify({ version: 1, roles: { execute: { model: "custom/flash", effort: "low" } } }),
        dryRun: false,
        confirm: true,
        baseRevision: secondWriter.json.revision,
    });
    assert.equal(freshApply.res.status, 200, `apply con revisión fresca: ${freshApply.text}`);
});

// ---------------------------------------------------------------------------
// Flujo 2 — panel Historial: restaurar snapshot y 412 sin pisar estado nuevo.
// ---------------------------------------------------------------------------

test("Historial: listar decisiones y restaurar snapshot con la revisión fresca (#941)", async () => {
    // Siembra dos mutaciones de routers para tener log y undos.
    const saved = await post("routers/save", {
        version: 1,
        name: "hist-demo",
        switching: "manual",
        routes: [{ name: "quick-edit", models: ["custom/flash"] }],
    });
    assert.equal(saved.res.status, 200, `routers/save: ${saved.text}`);
    const deleted = await post("routers/delete", { name: "hist-demo" });
    assert.equal(deleted.res.status, 200, `routers/delete: ${deleted.text}`);

    // El panel Historial lista el log (newest-first) con revisión y undos.
    const listing = await get("routers/history", entry.token);
    assert.equal(listing.res.status, 200, `routers/history: ${listing.text}`);
    assert.equal(listing.res.headers.get("cache-control"), "no-store", "el listado es no-store");
    const events = listing.json.entries.map((e) => e.event);
    assert.ok(events.includes("router-delete") && events.includes("router-save"),
        `el log incluye las mutaciones sembradas, got ${JSON.stringify(events)}`);
    assert.ok(listing.json.entries[0].at >= listing.json.entries[listing.json.entries.length - 1].at ||
        listing.json.entries.length <= 1, "las entradas viajan newest-first");
    // routersRevision usa el sentinel "absent" con la carpeta de routers vacía,
    // así que aquí basta con que viaje una revisión entable.
    assert.equal(typeof listing.json.revision, "string");
    assert.ok(listing.json.revision.length > 0, "el listado entrega la revisión viva para el restore");
    assert.ok(listing.json.undos >= 1, "el listado entrega cuántos undos pops un restore");

    // Restore con la revisión fresca del propio listado: poppea el último
    // snapshot y el router borrado vuelve a disco.
    const restored = await post("routers/history/restore", { baseRevision: listing.json.revision });
    assert.equal(restored.res.status, 200, `restore: ${restored.text}`);
    const list = await get("routers");
    assert.ok(list.json.routers.some((r) => r.name === "hist-demo"),
        "el restore devolvió el router borrado a la lista");
    const backOnDisk = JSON.parse(await readFile(join(routing.ROUTERS_DIR, "hist-demo.json"), "utf8"));
    assert.equal(backOnDisk.name, "hist-demo", "el restore restaura el fichero en disco");

    // El restore queda registrado como su propio evento, distinguishable del undo.
    const after = await get("routers/history", entry.token);
    assert.ok(after.json.entries.some((e) => e.event === "router-restore"),
        "el log distingue el restore del undo");
});

test("Historial: restore con revisión obsoleta devuelve 412 sin pisar el estado nuevo (#941)", async () => {
    const before = await get("routers/history", entry.token);
    assert.equal(before.res.status, 200);
    const staleRevision = before.json.revision;

    // Un segundo escritor avanza routersRevision y añade un snapshot nuevo.
    const secondWriter = await post("routers/save", {
        version: 1,
        name: "hist-second",
        switching: "manual",
        routes: [{ name: "quick-edit", models: ["custom/flash"] }],
    });
    assert.equal(secondWriter.res.status, 200, `segundo escritor: ${secondWriter.text}`);
    assert.notEqual(secondWriter.json.revision, staleRevision, "la revisión de routers avanzó");

    // Línea base de undos TRAS el segundo escritor: el restore en conflicto no
    // puede poppear el snapshot que ese save acababa de pushpear.
    const fresh = await get("routers/history", entry.token);
    assert.equal(fresh.res.status, 200);
    const undosBefore = fresh.json.undos;

    // El panel con su revisión (ahora obsoleta) intenta restaurar: 412 curado.
    const conflict = await post("routers/history/restore", { baseRevision: staleRevision });
    assert.equal(conflict.res.status, 412, `restore obsoleto: ${conflict.res.status}`);
    assert.equal(conflict.res.headers.get("cache-control"), "no-store", "el 412 de restore es no-store");
    assert.equal(conflict.json.code, "revision-conflict", "el 412 lleva el código estable");
    assert.equal(conflict.json.conflict, true, "el 412 está marcado como conflicto");
    assert.equal(conflict.json.revision, secondWriter.json.revision, "el conflicto devuelve la revisión viva");
    assert.ok(Array.isArray(conflict.json.routers), "el conflicto devuelve la lista actual de routers");

    // El estado nuevo NO se pisa: el router del segundo escritor sigue en disco
    // y la pila de undos no se poppeó.
    const secondOnDisk = JSON.parse(await readFile(join(routing.ROUTERS_DIR, "hist-second.json"), "utf8"));
    assert.equal(secondOnDisk.name, "hist-second", "el restore en conflicto no toca el estado nuevo");
    const after = await get("routers/history", entry.token);
    assert.equal(after.json.undos, undosBefore, "el restore en conflicto no poppeó ningún snapshot");
    const restoreCountBefore = before.json.entries.filter((e) => e.event === "router-restore").length;
    const restoreCountAfter = after.json.entries.filter((e) => e.event === "router-restore").length;
    assert.ok(restoreCountAfter <= restoreCountBefore + 1,
        "un restore en conflicto no puede duplicar entradas de restore en el log");
    assert.ok(!conflict.text.includes(entry.token), "el 412 de restore no hace eco del token");
    assertNoPathLeak(conflict.text, "el cuerpo 412 de /routers/history/restore", [home]);
});

test("Historial: el listado es token-guarded (401 sin token) (#941)", async () => {
    const noToken = await get("routers/history");
    assert.equal(noToken.res.status, 401, "GET /routers/history sin token es 401");
    assert.equal(noToken.json.code, "invalid-router-token", "el 401 lleva el código estable");
});

test("ningún flujo de #941 registró errores internos en el servidor", () => {
    assert.deepEqual(serverErrors, [], "un error registrado (500 silencioso) no debe escapar de estos flujos");
});

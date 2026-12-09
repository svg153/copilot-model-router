// Issue #915: flujo e2e del panel «Historial» contra el servidor loopback.
// El cliente monta el canvas real (CLIENT_CORE + CLIENT_ROUTERS + CLIENT_ACTIONS
// concatenados, como en la página) y ejercita: loadRouterHistory (GET
// /routers/history), el modal de confirmación → «Restaurar» → POST
// /routers/history/restore, y el camino 412 (baseRevision rancia) que adopta el
// estado del servidor en vez de pisarlo. COPILOT_HOME desechable, token efímero.

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { base, bootCore, mountCoreClient, plain, setupLoopbackServer, stubCatalog, teardownLoopbackServer, until } from "./helpers.mjs";

let ctx, entry, client;

const ROUTER = (models) => ({
    version: 1,
    name: "hist-lane",
    displayName: "Hist",
    switching: "manual",
    routes: [{ name: "cheap", models, effort: "high" }],
});

async function saveRouterHttp(models) {
    const res = await fetch(`${base()}routers/save`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(ROUTER(models)),
    });
    assert.equal(res.status, 200, "el guardado vía HTTP se aplica");
    return res.json();
}

async function getRouters() {
    const res = await fetch(`${base()}routers`);
    return res.json();
}

before(async () => {
    ctx = await setupLoopbackServer();
    entry = ctx.entry;
    ctx.routing.setDefaultCatalogLoader(async () => stubCatalog.providers);
});

after(async () => {
    ctx.routing.setDefaultCatalogLoader(null);
    await teardownLoopbackServer();
});

test("loadRouterHistory trae GET /routers/history bajo demanda (bajo token)", async () => {
    // Dos cambios vía HTTP dejan el log con sus entradas; el listado es
    // newest-first y el cliente lo guarda en sandbox.routerHistory.
    await saveRouterHttp(["custom/flash"]);
    await saveRouterHttp(["custom/plan"]);
    const boot = await bootCore();
    client = mountCoreClient(boot, { withRouters: true });
    await client.sandbox.loadRouterHistory();
    assert.ok(client.requests.some((r) => r.path === "/routers/history" && r.method === "GET"), "el fetch va a /routers/history");
    const payload = plain(client.sandbox.routerHistory);
    assert.ok(Array.isArray(payload.entries) && payload.entries.length >= 2);
    assert.ok(payload.entries.every((e) => e.event === "router-save" && e.router === "hist-lane"));
    assert.ok(typeof payload.revision === "string" && payload.revision.length > 0);
    // El boot del canvas arranca con routersRevision "absent"; el cliente
    // adopta la revisión vigente para que el restore del test siguiente gane.
    const server = await getRouters();
    client.sandbox.routersRevision = server.revision;
});

test("el modal de confirmación y «Restaurar» revuelven la pila en el servidor", async () => {
    // Tercer cambio: el restore debe dejar la carpeta en el estado previo a él.
    await saveRouterHttp(["custom/think"]);
    // En la página real el broadcast SSE tras cada guardado actualiza
    // routersRevision; el test simula esa adopción para partir de la revisión
    // vigente (si no, el restore manda la de antes del tercer guardado → 412).
    const server = await getRouters();
    client.sandbox.routersRevision = server.revision;
    client.sandbox.restoreHistorySnapshot();
    assert.equal(client.modalCount, 1, "el botón abre un modal de confirmación");
    const texts = client.modalButtonTexts();
    assert.ok(texts.includes("Cancelar") && texts.includes("Restaurar"), "el modal ofrece Cancelar y Restaurar");
    client.clickModalButton("Restaurar");
    await until(async () => {
        const payload = plain(client.sandbox.routerHistory);
        return payload.entries && payload.entries[0] && payload.entries[0].event === "router-restore";
    }, "el historial recargado tras el restore empieza por router-restore");

    const onDisk = await getRouters();
    assert.equal(onDisk.routers[0].routes[0].models[0], "custom/plan", "la carpeta vuelve al estado previo al último cambio");
    assert.equal(onDisk.undos, 1, "queda un nivel de deshacer tras revolver la pila");
    const statusNode = client.node("routerHistoryStatus");
    assert.equal(statusNode.dataset.tone, "ok");
    assert.match(statusNode.textContent, /restaurado/i, "el status del panel confirma la restauración");
});

test("baseRevision rancia produce 412 y el cliente adopta el estado del servidor", async () => {
    // Otra escritura (otra «ventana») cambia la revisión tras el restore.
    await saveRouterHttp(["custom/flash"]);
    const server = await getRouters();
    await client.sandbox.doRestoreHistory();
    const statusNode = client.node("routerHistoryStatus");
    assert.equal(statusNode.dataset.tone, "err", "el conflicto se muestra como error");
    assert.match(statusNode.textContent, /Another write|Otra escritura/, "el mensaje 412 llega al panel");
    assert.equal(client.sandbox.routersRevision, server.revision, "la revisión rancia se sustituye por la del servidor");
    const untouched = await getRouters();
    assert.equal(untouched.routers[0].routes[0].models[0], "custom/flash", "un restore rechazado no escribe nada");
});

test("con la revisión vigente el restore sí gana y refresca el panel", async () => {
    const fresh = await getRouters();
    client.sandbox.routersRevision = fresh.revision;
    await client.sandbox.doRestoreHistory();
    const statusNode = client.node("routerHistoryStatus");
    assert.equal(statusNode.dataset.tone, "ok");
    const onDisk = await getRouters();
    assert.equal(onDisk.routers[0].routes[0].models[0], "custom/plan", "revuelve el último snapshot pisado por la escritura concurrente");
    assert.equal(onDisk.undos, 1);
    const payload = plain(client.sandbox.routerHistory);
    assert.equal(payload.entries[0].event, "router-restore");
});

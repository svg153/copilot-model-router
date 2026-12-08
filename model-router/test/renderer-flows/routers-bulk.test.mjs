// Issue #750: flujo de exportación/importación en lote de routers con
// selección (renderer-flows contra el servidor loopback real).
//
// Mismo patrón que routers.test.mjs: el cliente es la cadena CLIENT_ROUTERS
// inyectada en un `vm` con fetch/post apuntando al servidor real. La selección
// (bulkSelection/setBulkSelection*) y las acciones bulk (loadBulkExport,
// applyImportBulkProfile) se prueban contra el servidor de verdad: el export
// valida el contrato HTTP sin disparar el download (que necesita Blob/URL,
// inexistentes en el sandbox) y el import valida el all-or-nothing.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
    mountRoutersClient,
    plain,
    seedRouter,
    serverSnapshot,
    setupLoopbackServer,
    stubCatalog,
    teardownLoopbackServer,
} from "./helpers.mjs";

const BULK_FORMAT = "copilot-model-router-bulk-router-profile";
const BULK_A = {
    version: 1,
    name: "bulk-a",
    switching: "manual",
    routes: [{ name: "planning", models: ["custom/think"], effort: "high" }],
};
const BULK_B = {
    version: 1,
    name: "bulk-b",
    switching: "auto",
    routes: [{ name: "cheap-docs", models: ["custom/flash"], effort: "low" }],
};

let ctx, routing;

before(async () => {
    ctx = await setupLoopbackServer();
    routing = ctx.routing;
    // La validación de pines usa el loader por defecto de routing-core; sin él
    // la validación es un no-op estricto y un pin fantasma se colaría.
    routing.setDefaultCatalogLoader(async () => stubCatalog.providers);
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    await teardownLoopbackServer();
});

test("la selección en lote añade, quita y selecciona todo (#750)", async () => {
    await seedRouter(BULK_A);
    await seedRouter(BULK_B);
    const payload = await (await fetch(`${ctx.entry.url}routers`)).json();
    const client = mountRoutersClient({
        routers: plain(payload.routers),
        routersRevision: payload.revision,
        routersUndos: payload.undos,
    });

    assert.deepEqual(plain(client.selectedRouterNames()), [], "arranca sin selección");
    client.setBulkSelection("bulk-a", true);
    client.setBulkSelection("bulk-b", true);
    assert.deepEqual(plain(client.selectedRouterNames()), ["bulk-a", "bulk-b"]);
    client.setBulkSelection("bulk-a", false);
    assert.deepEqual(plain(client.selectedRouterNames()), ["bulk-b"], "destildar quita el nombre");
    client.setBulkSelectionAll(true);
    assert.deepEqual(plain(client.selectedRouterNames()).sort(), ["bulk-a", "bulk-b"]);
    client.setBulkSelectionAll(false);
    assert.deepEqual(plain(client.selectedRouterNames()), []);
});

test("loadBulkExport descarga el documento bulk de la selección (#750)", async () => {
    const client = mountRoutersClient({ routers: [BULK_A, BULK_B] });
    const profile = plain(await client.loadBulkExport(["bulk-a", "bulk-b"]));
    assert.equal(profile.format, BULK_FORMAT);
    assert.equal(profile.version, 1);
    assert.ok(typeof profile.exportedAt === "string" && profile.exportedAt);
    assert.deepEqual(profile.routers.map((r) => r.name), ["bulk-a", "bulk-b"]);

    // Un nombre desconocido lanza con el código del servidor (nunca un 500).
    await assert.rejects(client.loadBulkExport(["no-such-router"]), (error) => {
        assert.equal(error.code, "router-not-found");
        return true;
    });
});

test("applyImportBulkProfile importa el lote, sincroniza y limpia la selección (#750)", async () => {
    const before = await serverSnapshot();
    const client = mountRoutersClient({
        routers: plain(before.names.map((name) => ({ version: 1, name }))),
        routersRevision: before.revision,
        routersUndos: before.undos,
    });
    client.setBulkSelection("bulk-a", true);
    const profile = plain(await client.loadBulkExport(["bulk-a", "bulk-b"]));

    await client.applyImportBulkProfile(profile);
    const bulkPosts = client.posts.filter((p) => p.path === "/routers/import-bulk");
    assert.equal(bulkPosts.length, 1);
    assert.equal(bulkPosts[0].body.format, BULK_FORMAT);
    assert.equal(bulkPosts[0].body.baseRevision, before.revision, "el import manda la revisión actual");
    assert.match(client.status, /2 router\(s\) importados/);
    assert.equal(client.tone, "ok");
    const after = await serverSnapshot();
    assert.ok(after.names.includes("bulk-a") && after.names.includes("bulk-b"), "el servidor tiene ambos routers");
    assert.equal(client.routersRevision, after.revision, "la revisión pasa a la del servidor");
    assert.deepEqual(plain(client.selectedRouterNames()), [], "la selección se limpia tras importar");
});

test("un 400 con items reporta cada router fallido y no escribe nada (#750)", async () => {
    const before = await serverSnapshot();
    const client = mountRoutersClient({ routersRevision: before.revision, routersUndos: before.undos });
    const profile = plain(await client.loadBulkExport(["bulk-a", "bulk-b"]));
    // El segundo ítem lleva un pin que el catálogo no puede confirmar.
    profile.routers[1].routes = [{ name: "ghost", models: ["phantom-model"] }];

    await client.applyImportBulkProfile(profile);
    assert.match(client.status, /Importación cancelada/);
    assert.equal(client.tone, "err");
    // El harness stubuea errorCodeDetail a String(code): el código por ítem
    // debe aparecer en el reporte, y el router válido no se menciona como error.
    assert.match(client.status, /bulk-b.*pins-unconfirmed/);
    const after = await serverSnapshot();
    assert.deepEqual(after.names, before.names, "nada se escribió (all-or-nothing)");
});

test("un 412 al importar en lote adopta el conflicto del servidor (#750)", async () => {
    const before = await serverSnapshot();
    const stale = "stale-revision-000";
    const client = mountRoutersClient({ routersRevision: stale, routersUndos: before.undos });
    const profile = plain(await client.loadBulkExport(["bulk-a"]));

    await client.applyImportBulkProfile(profile);
    const bulkPosts = client.posts.filter((p) => p.path === "/routers/import-bulk");
    assert.equal(bulkPosts[0].body.baseRevision, stale, "el import manda la revisión stale a propósito");
    assert.equal(client.tone, "err");
    const server = await serverSnapshot();
    assert.equal(client.routersRevision, server.revision, "la revisión pasa a la del servidor, no la stale");
});

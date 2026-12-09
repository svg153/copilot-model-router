// Issue #858: la cadena de fallback del router (fallbackOrder, #838) se edita
// en el panel de routers. El editor la conserva al clonar, la envía en
// /routers/save y el servidor la revalida contra el catálogo (ids que no
// resuelven → pins-unconfirmed). Fichero propio con servidor loopback
// aislado: no toca la pila de undo compartida de routers.test.mjs.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
    base,
    mountRoutersClient,
    plain,
    serverSnapshot,
    setupLoopbackServer,
    stubCatalog,
    teardownLoopbackServer,
} from "./helpers.mjs";

let ctx, routing;

before(async () => {
    ctx = await setupLoopbackServer();
    routing = ctx.routing;
    // El save estricto valida contra el catálogo registrado vía
    // setDefaultCatalogLoader (mismo patrón que apply-preview.test.mjs): sin él
    // detectedCatalog() devuelve [] y la validación pins-unconfirmed se omite.
    routing.setDefaultCatalogLoader(async () => stubCatalog.providers);
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    await teardownLoopbackServer();
});

test("cloneRouterForEditor conserva la cadena de fallback del router", () => {
    const client = mountRoutersClient({});
    const router = {
        name: "fb",
        switching: "manual",
        fallbackOrder: ["custom/think", "custom/flash"],
        routes: [{ name: "solo", models: ["custom/flash"] }],
    };
    const draft = plain(client.sandbox.cloneRouterForEditor(router));
    assert.deepEqual(draft.fallbackOrder, ["custom/think", "custom/flash"],
        "editar no debe perder la cadena de fallback");
    const fresh = plain(client.sandbox.cloneRouterForEditor({ ...router, fallbackOrder: undefined }));
    assert.deepEqual(fresh.fallbackOrder, [], "sin cadena el draft arranca vacía");
});

test("guardar un router envía y persiste la cadena de fallback", async () => {
    const snapshot = await serverSnapshot();
    const client = mountRoutersClient({ routersRevision: snapshot.revision });
    client.setDraft({
        name: "fb-router",
        switching: "manual",
        routes: [{ name: "cheap-docs", models: "custom/flash" }],
        fallbackOrder: ["custom/think", "custom/plan"],
    });
    await client.doSaveRouter();
    assert.equal(client.posts.length, 1);
    assert.equal(client.posts[0].path, "/routers/save");
    assert.deepEqual(plain(client.posts[0].body.fallbackOrder), ["custom/think", "custom/plan"]);
    assert.match(client.status, /fb-router.*guardado/);
    assert.equal(client.tone, "ok");
    const payload = await (await fetch(`${base()}routers`)).json();
    const stored = payload.routers.find((r) => r.name === "fb-router");
    assert.ok(stored, "el servidor persistió el router");
    assert.deepEqual(stored.fallbackOrder, ["custom/think", "custom/plan"],
        "GET /routers devuelve la cadena tal cual se guardó");
});

test("una cadena de fallback vacía no se envía (ausente = sin failover)", async () => {
    const snapshot = await serverSnapshot();
    const client = mountRoutersClient({ routersRevision: snapshot.revision });
    client.setDraft({
        name: "fb-none",
        switching: "manual",
        routes: [{ name: "solo", models: "custom/flash" }],
        fallbackOrder: [],
    });
    await client.doSaveRouter();
    assert.equal("fallbackOrder" in client.posts[0].body, false,
        "cadena vacía = clave ausente (#838: default sin failover)");
    const payload = await (await fetch(`${base()}routers`)).json();
    const stored = payload.routers.find((r) => r.name === "fb-none");
    assert.ok(stored);
    assert.equal("fallbackOrder" in stored, false);
});

test("un id de fallback que no resuelve contra el catálogo se rechaza (pins-unconfirmed)", async () => {
    const snapshot = await serverSnapshot();
    const client = mountRoutersClient({ routersRevision: snapshot.revision });
    client.setDraft({
        name: "fb-bad",
        switching: "manual",
        routes: [{ name: "solo", models: "custom/flash" }],
        // Id desnudo que ningún modelo del catálogo confirma: resolveOrNull lo
        // deja null y el save estricto responde pins-unconfirmed.
        fallbackOrder: ["modelo-fantasma"],
    });
    await client.doSaveRouter();
    assert.equal(client.tone, "err");
    assert.match(client.status, /modelo-fantasma/, "el cliente muestra el motivo del servidor");
    const payload = await (await fetch(`${base()}routers`)).json();
    assert.ok(!payload.routers.some((r) => r.name === "fb-bad"),
        "el servidor no persiste un router con fallback no confirmado");
});

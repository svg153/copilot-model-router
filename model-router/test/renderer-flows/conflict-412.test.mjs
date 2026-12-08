// Issue #399: cobertura e2e del flujo de error 412 (conflicto de versión/ETag).
// El servidor aplica concurrencia optimista sobre routing.json (routes.mjs:241)
// y sobre la carpeta de routers (routes.mjs:192-193): si el cliente manda una
// baseRevision rancia (la "ETag" que creía vigente), la escritura se rechaza con
// 412 y un cuerpo claro; el reintento con la revisión fresca que el propio 412
// devuelve sí gana. Se ejercita de extremo a extremo contra el servidor loopback
// con COPILOT_HOME desechable y el token efímero del loopback (sin secretos).

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { base, setupLoopbackServer, stubCatalog, teardownLoopbackServer } from "./helpers.mjs";

let ctx, entry;

before(async () => {
    ctx = await setupLoopbackServer();
    entry = ctx.entry;
    // Cablea el mismo catálogo stub que sirve /catalog para que saveRouting y
    // saveRouter validen y normalicen los pines contra él (como en producción,
    // cf. scripts/e2e.mjs). Mismo proceso de test => misma instancia de módulo.
    ctx.routing.setDefaultCatalogLoader(async () => stubCatalog.providers);
});

after(async () => {
    ctx.routing.setDefaultCatalogLoader(null);
    await teardownLoopbackServer();
});

async function getJson(path) {
    const res = await fetch(`${base()}${path}`);
    return { status: res.status, body: await res.json() };
}

async function postJson(path, body) {
    const res = await fetch(`${base()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
}

test("412: guardar routing con una baseRevision rancia devuelve conflicto y el reintento fresco gana", async () => {
    // La revisión actual es la "ETag" que el cliente creería vigente.
    const initial = await getJson("routing");
    assert.equal(initial.status, 200);
    const staleRevision = initial.body.revision;

    // Un guardado legítimo con la revisión vigente la hace cambiar.
    const legit = await postJson("routing", {
        baseRevision: staleRevision,
        roles: { plan: { model: "custom/flash" } },
    });
    assert.equal(legit.status, 200, "el guardado legítimo se aplica");
    const freshRevision = legit.body.revision;
    assert.notEqual(freshRevision, staleRevision, "el guardado legítimo muda la revisión del disco");

    // Reintentar con la ETag rancia ahora choca contra la revisión nueva.
    const conflict = await postJson("routing", {
        baseRevision: staleRevision,
        roles: { plan: { model: "custom/think" } },
    });
    assert.equal(conflict.status, 412, "la baseRevision rancia produce 412");
    assert.equal(conflict.body.conflict, true, "el cuerpo marca el conflicto");
    // Issue #682: el code estable habilita el mapeo i18n del renderer.
    assert.equal(conflict.body.code, "revision-conflict", "el 412 lleva el code estable para i18n");
    assert.equal(typeof conflict.body.error, "string", "el 412 lleva un mensaje claro");
    assert.ok(conflict.body.error.length > 0, "el mensaje del 412 no está vacío");
    assert.equal(conflict.body.revision, freshRevision, "el 412 entrega la revisión real del disco");
    assert.ok(conflict.body.routing, "el 412 devuelve el documento actual de routing");

    // El reintento con la revisión fresca que el 412 entregó sí gana.
    const retry = await postJson("routing", {
        baseRevision: freshRevision,
        roles: { plan: { model: "custom/think" } },
    });
    assert.equal(retry.status, 200, "el reintento con la ETag fresca se aplica");
    assert.ok(retry.body.revision, "el reintento devuelve la revisión");
});

test("412: guardar un router con una baseRevision rancia devuelve conflicto y el reintento fresco gana", async () => {
    // La revisión de routers que devuelve el servidor es la "ETag" del cliente.
    const initial = await getJson("routers");
    assert.equal(initial.status, 200);
    const staleRevision = initial.body.revision;

    // Primer guardado legítimo: crea el router y muda la revisión.
    const legit = await postJson("routers/save", {
        version: 1,
        name: "conflict-lane",
        switching: "manual",
        routes: [{ name: "cheap", models: ["custom/flash"] }],
        baseRevision: staleRevision,
    });
    assert.equal(legit.status, 200, "el guardado legítimo del router se aplica");
    const freshRevision = legit.body.revision;
    assert.notEqual(freshRevision, staleRevision, "el guardado legítimo muda la revisión de routers");

    // Reintentar con la ETag rancia choca (ruta /routers/* => 412 con routers[]).
    const conflict = await postJson("routers/save", {
        version: 1,
        name: "conflict-lane-2",
        switching: "manual",
        routes: [{ name: "cheap", models: ["custom/think"] }],
        baseRevision: staleRevision,
    });
    assert.equal(conflict.status, 412, "la baseRevision rancia de routers produce 412");
    assert.equal(conflict.body.conflict, true, "el cuerpo marca el conflicto");
    // Issue #682: el code estable habilita el mapeo i18n del renderer.
    assert.equal(conflict.body.code, "revision-conflict", "el 412 de routers lleva el code estable para i18n");
    // Issue #703: el texto del cable es la constante fija neutral en inglés —
    // nunca el mensaje crudo — y ningún texto en español se cuela en esta ruta.
    assert.equal(
        conflict.body.error,
        "Another write saved changes before you; reload and retry.",
        "el 412 de routers lleva el wire text fijo EN"
    );
    assert.doesNotMatch(conflict.body.error, /[áéíóúñ¿¡]/, "el mensaje del 412 no contiene caracteres españoles");
    assert.equal(typeof conflict.body.error, "string", "el 412 lleva un mensaje claro");
    assert.ok(Array.isArray(conflict.body.routers), "el 412 de routers devuelve la lista actual");
    assert.equal(conflict.body.revision, freshRevision, "el 412 entrega la revisión real de routers");

    // Reintento con la revisión fresca: gana.
    const retry = await postJson("routers/save", {
        version: 1,
        name: "conflict-lane-2",
        switching: "manual",
        routes: [{ name: "cheap", models: ["custom/think"] }],
        baseRevision: freshRevision,
    });
    assert.equal(retry.status, 200, "el reintento con la ETag fresca de routers se aplica");
});

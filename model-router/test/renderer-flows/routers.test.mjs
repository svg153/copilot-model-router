// Issue #376: flujo de routers (CLIENT_ROUTERS, e2e contra el servidor loopback).
// Extraído de renderer-flows.test.mjs (líneas 61–90 constantes + 272–466 tests).
//
// El cliente es una cadena plantilla inyectada en el HTML, así que se ejecuta
// en un `vm` con `fetch`/`post` apuntando al servidor real — misma técnica que
// routers-revision-refresh.test.mjs, con harness propio (helpers.mjs).
//
// Orden sensible al estado compartido: los tests de este fichero encadenan la
// pila de undo del servidor, no reordenar.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
    base,
    flags,
    mountRoutersClient,
    mountRoutersFilterClient,
    plain,
    seedRouter,
    serverSnapshot,
    setupLoopbackServer,
    teardownLoopbackServer,
    walkButtons,
} from "./helpers.mjs";

// Texto plano de un subárbol del toy DOM (para asertar el preview diff de #747).
function collectText(node, out = []) {
    if (typeof node.textContent === "string" && node.textContent) out.push(node.textContent);
    for (const child of node.children || []) collectText(child, out);
    return out;
}

const FAST_LANE = {
    version: 1,
    name: "fast-lane",
    displayName: "Fast lane",
    switching: "auto",
    routes: [
        { name: "cheap-docs", models: ["custom/flash"], effort: "low", when: "documentación y ediciones triviales" },
        { name: "planning", models: ["custom/think"], when: "planificar o diseñar" },
    ],
};

// Router con una ruta que matchea el hint de `plan` y otra de `execute`:
// el apply debe pinear ambos roles con los modelos del catálogo.
const PIN_ROUTER = {
    version: 1,
    name: "pin-router",
    switching: "manual",
    routes: [
        { name: "planning", models: ["custom/think"], effort: "high", when: "planificar o diseñar" },
        { name: "cheap-docs", models: ["custom/flash"], effort: "low", when: "ediciones triviales" },
    ],
};

const GHOST_ROUTER = {
    version: 1,
    name: "ghost-router",
    switching: "manual",
    routes: [{ name: "cheap-docs", models: ["custom/flash"], effort: "low" }],
};

let ctx, routing;

before(async () => {
    ctx = await setupLoopbackServer();
    routing = ctx.routing;
});

after(async () => {
    await teardownLoopbackServer();
});

test("undo sin versión previa responde 400 y el cliente muestra el motivo del servidor", async () => {
    // Primero de la serie: todavía no hay ningún guardado que haya escrito
    // snapshot, así que /routers/undo debe fallar con el ClientError de
    // routing-persistence ("No hay una versión anterior…") → HTTP 400.
    await seedRouter(FAST_LANE);
    const client = mountRoutersClient({ routers: [FAST_LANE] });
    await client.doUndoRouters();
    assert.equal(client.posts.length, 1);
    assert.equal(client.posts[0].path, "/routers/undo");
    assert.match(client.status, /No se pudo deshacer/);
    assert.match(client.status, /No hay una versión anterior/);
    assert.equal(client.tone, "err");
});

test("guardar un router nuevo sincroniza la lista, la revisión y el estado", async () => {
    const before = await serverSnapshot();
    const client = mountRoutersClient({ routersRevision: before.revision });
    client.setDraft({
        name: "night-batch",
        switching: "manual",
        displayName: "Night batch",
        routes: [{ name: "cheap-docs", models: "custom/flash, custom/think", effort: "low", enforcement: "required" }],
    });
    await client.doSaveRouter();
    assert.equal(client.posts.length, 1);
    assert.equal(client.posts[0].path, "/routers/save");
    const body = client.posts[0].body;
    assert.equal(body.name, "night-batch");
    assert.equal(body.originalName, undefined, "un guardado sin renombrar no envía originalName");
    assert.deepEqual(plain(body.routes[0].models), ["custom/flash", "custom/think"], "el string de models se parte por comas");
    assert.equal(body.routes[0].enforcement, "required");
    assert.equal(body.baseRevision, before.revision);
    assert.match(client.status, /night-batch.*guardado/);
    assert.equal(client.tone, "ok");
    const after = await serverSnapshot();
    assert.ok(after.names.includes("night-batch"), "el servidor tiene el router nuevo");
    assert.notEqual(after.revision, before.revision);
    assert.equal(client.routersRevision, after.revision, "la revisión viene de la respuesta del save");
    assert.ok(client.routers.some((r) => r.name === "night-batch"), "la lista del cliente incluye el router nuevo");
    assert.equal(client.sandbox.routerEditorDraft, null, "el draft se limpia tras guardar");
});

test("renombrar envía originalName y el servidor retira el fichero viejo (#146)", async () => {
    const before = await serverSnapshot();
    const client = mountRoutersClient({ routersRevision: before.revision });
    client.setDraft({
        name: "fast-lane-v2",
        switching: "auto",
        routes: [{ name: "planning", models: "custom/think", when: "planificar o diseñar" }],
    });
    await client.doSaveRouter("fast-lane");
    assert.equal(client.posts[0].path, "/routers/save");
    const body = client.posts[0].body;
    assert.equal(body.name, "fast-lane-v2");
    assert.equal(body.originalName, "fast-lane", "el rename informa del nombre previo");
    assert.match(client.status, /fast-lane-v2.*guardado/);
    assert.equal(client.tone, "ok");
    const after = await serverSnapshot();
    assert.ok(!after.names.includes("fast-lane"), "el nombre viejo desaparece de la lista");
    assert.ok(after.names.includes("fast-lane-v2"));
    assert.equal(existsSync(join(routing.ROUTERS_DIR, "fast-lane.json")), false, "el fichero viejo se borra en disco");
});

test("undo del renombrado restaura el nombre previo (#146, flujo completo)", async () => {
    // El snapshot lo escribió el guardado anterior: justo antes del rename.
    const client = mountRoutersClient({});
    await client.doUndoRouters();
    assert.equal(client.posts[0].path, "/routers/undo");
    assert.match(client.status, /restaurado/);
    assert.equal(client.tone, "ok");
    const after = await serverSnapshot();
    assert.ok(after.names.includes("fast-lane"), "el nombre previo vuelve");
    assert.ok(!after.names.includes("fast-lane-v2"), "el fichero del rename se retira");
    assert.equal(existsSync(join(routing.ROUTERS_DIR, "fast-lane-v2.json")), false);
    assert.equal(client.sandbox.routerEditorDraft, null);
});

test("borrar un router informa y sincroniza lista y revisión", async () => {
    const before = await serverSnapshot();
    const client = mountRoutersClient({ routersRevision: before.revision });
    await client.doDeleteRouter("night-batch");
    assert.equal(client.posts[0].path, "/routers/delete");
    assert.deepEqual(plain(client.posts[0].body), { name: "night-batch", baseRevision: before.revision });
    assert.match(client.status, /night-batch.*borrado/);
    assert.equal(client.tone, "ok");
    const after = await serverSnapshot();
    assert.ok(!after.names.includes("night-batch"));
    assert.equal(client.routersRevision, after.revision);
});

test("un 412 al borrar adopta el conflicto del servidor y resincroniza la revisión", async () => {
    await seedRouter(GHOST_ROUTER);
    const stale = "stale-revision-000";
    const client = mountRoutersClient({ routersRevision: stale });
    await client.doDeleteRouter("ghost-router");
    assert.equal(client.posts[0].body.baseRevision, stale, "el delete manda la revisión stale a propósito");
    assert.equal(client.tone, "err");
    assert.ok(client.status.length > 0, "el status refleja el error del servidor");
    const server = await serverSnapshot();
    assert.ok(
        client.routers.some((r) => r.name === "ghost-router"),
        "la lista se adopta del payload del 412"
    );
    assert.equal(client.routersRevision, server.revision, "la revisión pasa a la del servidor, no la stale");
});

test("aplicar un router pisa los pines de roles y no contamina routersRevision (#102)", async () => {
    await seedRouter(PIN_ROUTER);
    const before = await serverSnapshot();
    const client = mountRoutersClient({
        routersRevision: before.revision,
        state: { version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } },
    });
    await client.doApplyRouter("pin-router");
    // Issue #772: el apply pasa antes por el modal de preview; nada se escribe
    // hasta pulsar «Aplicar router».
    assert.equal(client.modalCount, 1, "el preview abre su modal");
    assert.equal(client.posts.length, 0, "el preview solo lectura no escribe");
    const previewConfirm = walkButtons(client.modals[0]).find((b) => b.textContent === "Aplicar router");
    assert.ok(previewConfirm, "el modal de preview debe tener botón «Aplicar router»");
    await previewConfirm.onclick();
    assert.equal(client.posts[0].path, "/routers/apply");
    assert.deepEqual(plain(client.posts[0].body), { name: "pin-router" });
    // Rutas "planning"/"cheap-docs" matchean los hints de plan/execute.
    assert.equal(client.state.roles.plan.model, "custom/think");
    assert.equal(client.state.roles.plan.effort, "high");
    assert.equal(client.state.roles.execute.model, "custom/flash");
    assert.equal(client.dirty, false);
    assert.deepEqual(plain(client.savedRouting), plain(client.state), "savedRouting rebasa el diff tras apply");
    assert.match(client.status, /pin-router.*aplicado/);
    assert.match(client.status, /plan→planning/);
    assert.match(client.status, /execute→cheap-docs/);
    assert.equal(client.tone, "ok");
    assert.equal(client.routersRevision, before.revision, "apply devuelve la revisión de routing, no la de routers");
});

test("un apply degradado (200 con warning) se muestra como warn sin perder la persistencia (#120)", async () => {
    flags.subagentSettingsFail = true;
    try {
        const before = await serverSnapshot();
        const client = mountRoutersClient({ routersRevision: before.revision });
        await client.doApplyRouter("pin-router");
        // Issue #772: confirmar el preview antes del POST real.
        const previewConfirm = walkButtons(client.modals[0]).find((b) => b.textContent === "Aplicar router");
        assert.ok(previewConfirm);
        await previewConfirm.onclick();
        assert.equal(client.posts[0].path, "/routers/apply");
        assert.equal(client.state.roles.plan.model, "custom/think", "el routing persistió igual (200, no 500)");
        assert.equal(client.tone, "warn");
        assert.match(client.status, /aplicado/);
        assert.match(client.status, /Guardado, pero no se pudo aplicar a la sesión activa/);
    } finally {
        flags.subagentSettingsFail = false;
    }
});

test("apply con cambios sin guardar abre el modal y no escribe (#119)", async () => {
    const client = mountRoutersClient({ dirty: true });
    await client.doApplyRouter("pin-router");
    assert.equal(client.posts.length, 0, "el modal bloquea el POST hasta confirmar");
    assert.equal(client.modalCount, 1);
});
// Issue #166: el undo es multi-paso y la UI informa de cuántos quedan.
// Último test del fichero: vacía la pila real y no debe afectar a los demás.
test("el indicador de deshaceres disponibles sigue la pila de snapshots (#166)", async () => {
    const client = mountRoutersClient({ routersUndos: (await serverSnapshot()).undos });
    const describe = () => {
        client.renderRouters();
        const count = Number(client.undoCount);
        assert.ok(Number.isInteger(count) && count >= 0, "el chip siempre expone un número");
        assert.match(client.undoText, count > 0
            ? new RegExp(`^Deshacer disponible: ${count}$`)
            : /^No queda ningún snapshot que deshacer$/);
        return count;
    };

    // Se agota la pila dejada por los tests previos: cada undo es un paso.
    let guard = 0;
    while (describe() > 0 && guard < 20) {
        await client.doUndoRouters();
        assert.match(client.status, /restaurado/);
        guard += 1;
    }
    assert.equal(describe(), 0, "la pila queda vacía");
    await client.doUndoRouters();
    assert.match(client.status, /No hay una versión anterior/);
    assert.equal(client.tone, "err", "pila agotada: el servidor responde 400");

    // Con la pila vacía, un guardado empuja el primer nivel y el undo lo deshace.
    client.setDraft({
        name: "undo-indicator",
        switching: "manual",
        routes: [{ name: "cheap-docs", models: "custom/flash" }],
    });
    await client.doSaveRouter();
    assert.equal(client.undos, 1, "la respuesta del save lleva la profundidad nueva");
    assert.equal(describe(), 1);
    const created = await serverSnapshot();
    assert.ok(created.names.includes("undo-indicator"));

    await client.doUndoRouters();
    assert.match(client.status, /restaurado/);
    assert.equal(describe(), 0, "un undo deshace solo el último paso");
    const restored = await serverSnapshot();
    assert.ok(!restored.names.includes("undo-indicator"), "el router creado desaparece al deshacer");
});

// Issue #746: los botones ▲/▼ reordenan la prioridad y la persisten por el
// flujo de guardado existente (/routers/save con baseRevision encadenada).
// Último test del fichero: siembra routers propios y no depende del estado
// que dejan los tests previos más allá de la posición de la lista.
test("moveRouter reordena la lista y persiste la prioridad (#746)", async () => {
    // Ficheros sembrados en orden alfabético INVERSO a la prioridad: la lista
    // debe seguir el priority, no el nombre del fichero.
    const route = [{ name: "solo", models: ["custom/flash"] }];
    await seedRouter({ version: 1, name: "re-c", priority: 1, switching: "manual", routes: route });
    await seedRouter({ version: 1, name: "re-b", priority: 2, switching: "manual", routes: route });
    await seedRouter({ version: 1, name: "re-a", priority: 3, switching: "manual", routes: route });

    const payload = await (await fetch(`${base()}routers`)).json();
    assert.deepEqual(payload.routers.slice(0, 3).map((r) => r.name), ["re-c", "re-b", "re-a"],
        "GET /routers ordena por priority explícito");

    const client = mountRoutersClient({
        routers: plain(payload.routers),
        routersRevision: payload.revision,
        routersUndos: payload.undos,
    });
    const names = () => client.routers.map((r) => r.name);
    assert.deepEqual(names().slice(0, 3), ["re-c", "re-b", "re-a"]);

    // Subir "re-a" (índice 2) la intercambia con "re-b" y persiste el orden.
    await client.moveRouter(2, -1);
    assert.deepEqual(names().slice(0, 3), ["re-c", "re-a", "re-b"]);
    assert.match(client.status, /Orden de routers guardado/);
    assert.equal(client.tone, "ok");

    // Persistencia vía el save existente: solo se re-graban los que cambiaron.
    const saves = client.posts.filter((p) => p.path === "/routers/save");
    assert.ok(saves.length >= 2, "el reorder usa /routers/save encadenando baseRevision");
    const byName = Object.fromEntries(saves.map((p) => [p.body.name, p.body.priority]));
    assert.equal(byName["re-a"], 2);
    assert.equal(byName["re-b"], 3);
    assert.equal(byName["re-c"], undefined, "un router sin cambio de prioridad no se re-graba");
    for (const post of saves) {
        assert.equal(typeof post.body.baseRevision, "string", "cada save lleva la revisión encadenada");
    }

    // Mover fuera de límites es un no-op: sin peticiones ni cambios.
    client.posts.length = 0;
    await client.moveRouter(0, -1);
    assert.equal(client.posts.length, 0);
    await client.moveRouter(client.routers.length - 1, 1);
    assert.equal(client.posts.length, 0, "el último de la lista no baja");
    assert.deepEqual(names().slice(0, 3), ["re-c", "re-a", "re-b"]);

    // Round-trip: tras recargar, el servidor devuelve el mismo orden.
    const reloaded = await (await fetch(`${base()}routers`)).json();
    assert.deepEqual(reloaded.routers.slice(0, 3).map((r) => r.name), ["re-c", "re-a", "re-b"]);
    assert.deepEqual(reloaded.routers.slice(0, 3).map((r) => r.priority), [1, 2, 3]);
});

// Issue #747: el modal de importación pinta un preview diff (add/update/keep)
// y el POST a /routers/import-router solo ocurre al pulsar confirmar.
// Último test del fichero: modifica fast-lane en el servidor (ya sembrado y
// restaurado por los tests de rename/undo) y no depende del estado posterior.
test("el modal de importación muestra el preview diff antes de confirmar (#747)", async () => {
    const payload = await (await fetch(`${base()}routers`)).json();
    const client = mountRoutersClient({
        routers: plain(payload.routers),
        routersRevision: payload.revision,
    });
    const incoming = plain(FAST_LANE);
    incoming.displayName = "Fast lane v2";
    incoming.routes[0].models = ["custom/plan"];
    client.sandbox.confirmImportRouterProfile({
        format: "copilot-model-router-router-profile",
        version: 1,
        router: incoming,
    });
    assert.equal(client.modalCount, 1);
    const text = collectText(client.modals[0]).join("\n");
    assert.match(text, /Preview de cambios/);
    assert.match(text, /actualizar router «fast-lane»/);
    assert.match(text, /ruta «cheap-docs» · pins: custom\/flash → custom\/plan/);
    assert.equal(client.posts.length, 0, "abrir el preview no escribe nada en el servidor");

    const confirm = walkButtons(client.modals[0]).find((b) => b.textContent === "Importar router");
    assert.ok(confirm, "el botón de confirmar sigue disponible tras el preview");
    await confirm.onclick();
    assert.equal(client.posts.length, 1);
    assert.equal(client.posts[0].path, "/routers/import-router");
    assert.equal(client.posts[0].body.router.displayName, "Fast lane v2");

    const after = await (await fetch(`${base()}routers`)).json();
    const stored = after.routers.find((r) => r.name === "fast-lane");
    assert.equal(stored.displayName, "Fast lane v2", "el servidor persiste el router importado");
});

// Issue #994: búsqueda con debounce + filtro por proveedor en el panel Routers.
// Último test del fichero: monta la lista sobre un DOM de juguete con routers
// en memoria y timers falsos — no toca el servidor ni la pila de undo.
test("la búsqueda y el filtro de proveedor filtran la lista de routers (#994)", () => {
    const client = mountRoutersFilterClient({
        routers: [
            {
                version: 1, name: "fast-lane", displayName: "Fast lane", switching: "auto",
                routes: [
                    { name: "cheap-docs", models: ["custom/flash"], effort: "low", when: "documentación y ediciones triviales" },
                    { name: "planning", models: ["custom/think"], when: "planificar o diseñar" },
                ],
            },
            {
                version: 1, name: "cloud-router", switching: "manual",
                description: "Routers de nube para tareas largas",
                routes: [{ name: "big", models: ["openai/gpt-x", "openai/gpt-6.2-sol"], when: "tareas largas" }],
            },
        ],
    });

    // El render inicial pinta todos los routers y rellena el filtro de
    // proveedor con «Todos» + los proveedores presentes (ordenados, con conteo).
    client.render();
    assert.deepEqual(client.cardNames(), ["Fast lane", "cloud-router"]);
    assert.deepEqual(client.providerOptions(), ["all", "custom", "openai"]);

    // Escribir en el buscador agenda UN timer de debounce; la lista no cambia
    // hasta que el timer dispara (<1 render tras el debounce).
    client.fire("routersSearch", "input", "cloud");
    assert.equal(client.pendingTimers, 1, "una tecla agenda un solo timer de debounce");
    assert.deepEqual(client.cardNames(), ["Fast lane", "cloud-router"], "sin disparar el debounce la lista no cambia");
    assert.equal(client.flushTimers(), 1);
    assert.deepEqual(client.cardNames(), ["cloud-router"], "la búsqueda filtra por nombre tras el debounce");
    assert.deepEqual(client.filters, { search: "cloud", provider: "all" });

    // La búsqueda no distingue mayúsculas y también casa con id de modelo y ruta.
    client.fire("routersSearch", "input", "CHEAP-DOCS");
    client.flushTimers();
    assert.deepEqual(client.cardNames(), ["Fast lane"], "la búsqueda casa con el nombre de la ruta");

    // Typing rápido: cada tecla cancela el timer anterior — una sola repintada.
    client.fire("routersSearch", "input", "g");
    client.fire("routersSearch", "input", "gp");
    assert.equal(client.pendingTimers, 1, "el debounce cancela el timer anterior");
    client.flushTimers();
    assert.deepEqual(client.cardNames(), ["cloud-router"], "filtra por modelo (gpt-x)");

    // Filtro por proveedor encima de la búsqueda: openai + «cheap-docs» nada.
    client.fire("routersSearch", "input", "");
    client.flushTimers();
    client.fire("routersProviderFilter", "change", "openai");
    assert.deepEqual(client.cardNames(), ["cloud-router"], "el filtro de proveedor repinta de inmediato");
    client.fire("routersSearch", "input", "cheap");
    client.flushTimers();
    assert.deepEqual(client.cardNames(), [], "sin coincidencias no se pinta ninguna tarjeta");
    const text = collectText(client.node("routersList")).join("\n");
    assert.match(text, /Ningún router coincide/);
    assert.equal(client.node("routersList").attrs.role, "presentation", "la lista filtrada a cero deja de anunciarse como lista");

    // Proveedor que desaparece de la lista: al repintar se resetea a «all».
    // La búsqueda «cheap» sigue activa, así que solo sobrevive Fast lane.
    client.fire("routersProviderFilter", "change", "anthropic");
    client.render();
    assert.equal(client.filters.provider, "all", "un proveedor ausente se resetea a «all»");
    assert.deepEqual(client.cardNames(), ["Fast lane"], "el reset quita el filtro de proveedor sin tocar la búsqueda");

    // El filtro es memoria: limpiar la búsqueda devuelve la lista original.
    client.fire("routersSearch", "input", "zzz");
    client.flushTimers();
    client.fire("routersSearch", "input", "");
    client.flushTimers();
    assert.deepEqual(client.cardNames(), ["Fast lane", "cloud-router"]);
});

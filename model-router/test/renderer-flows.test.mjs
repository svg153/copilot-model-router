// Issue #147: e2e real del cliente del renderer (sección CLIENT_ROUTERS) contra
// el servidor loopback. Los tests existentes montaban la misma cadena JS en un
// contexto `vm` pero cubrían flujos aislados (#102 revisión, #119 modal sucio,
// #121 merge del guardado). Aquí se recorren los flujos completos que vive el
// usuario: deshacer sin snapshot (400), guardar un router nuevo, renombrar
// (#146 originalName → el servidor retira el fichero viejo), deshacer el
// renombrado, borrar, un 412 al borrar (adopción del conflicto), aplicar un
// router (pines de roles + #102) y un apply degradado (#120: 200 con warning).
//
// El cliente es una cadena plantilla inyectada en el HTML, así que se ejecuta
// en un `vm` con `fetch`/`post` apuntando al servidor real — misma técnica que
// routers-revision-refresh.test.mjs, con harness propio y autocontenido.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createContext, runInContext } from "node:vm";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-147-"));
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

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
const { CLIENT_ROUTERS } = await import("../renderer/client-routers.mjs");

const stubCatalog = {
    providers: [
        {
            name: "custom",
            models: [
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                { id: "custom/think", label: "Think", vendor: "custom", tier: "mid" },
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-11-12T00:00:00.000Z",
};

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

// Flag mutable: cuando es true el servidor degrada el post-persist del apply
// (200 con warning en vez de 500) — mismo mecanismo que #120.
let subagentSettingsFail = false;

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        // notifyAfterPersist solo degrada cuando el paso LANZA: devolver false
        // deja applied=false pero sin warning (#120/#142).
        applySubagentSettings: async () => {
            if (subagentSettingsFail) throw new Error("settings apply failed (test)");
            return true;
        },
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;

/**
 * Siembra un router escribiendo el fichero directamente (sin pasar por
 * saveRouter) para NO crear snapshots de undo: el primer test necesita un
 * estado de routers sin versión previa que deshacer.
 */
async function seedRouter(doc) {
    await mkdir(routing.ROUTERS_DIR, { recursive: true });
    await writeFile(join(routing.ROUTERS_DIR, `${doc.name}.json`), JSON.stringify(doc, null, 2));
}

const serverSnapshot = async () => {
    const payload = await (await fetch(`${base()}routers`)).json();
    return { names: payload.routers.map((r) => r.name), revision: payload.revision, undos: payload.undos };
};

// Los objetos que produce el código del cliente viven en el contexto `vm` y
// traen sus propios prototipos: deepStrictEqual los rechaza aunque la forma
// coincida. Round-trip por JSON para comparar formas, no proveniencias.
const plain = (value) => JSON.parse(JSON.stringify(value));

function makeNode(tag) {
    return {
        tag,
        children: [],
        style: {},
        dataset: {},
        append() {
            for (const item of Array.prototype.flat.call(arguments)) {
                if (item) this.children.push(item);
            }
        },
        replaceChildren() { this.children = []; },
        focus() {},
        querySelector() { return null; },
    };
}

function elShim(tag, props) {
    const node = makeNode(tag);
    if (props) Object.assign(node, props);
    return node;
}

/**
 * Monta la sección de routers del canvas sobre el servidor real. Devuelve el
 * estado global del cliente, los POST emitidos y los modales abiertos.
 */
function mountRoutersClient({ routers = [], routersRevision = "absent", routersUndos = 0, state, dirty = false }) {
    const posts = [];
    const modals = [];
    const statusNode = { textContent: "", dataset: {} };
    // Issue #166: nodo del indicador de deshaceres disponibles.
    const undoNode = { textContent: "", dataset: {} };

    async function fetchImpl(path, init) {
        return fetch(new URL(path, base()), init);
    }

    const sandbox = {
        fetch: fetchImpl,
        console,
        document: {
            getElementById: (id) => {
                if (id === "routersStatus") return statusNode;
                if (id === "routersUndoInfo") return undoNode;
                return null;
            },
        },
        clear: () => null,
        el: elShim,
        renderAll: () => {},
        L: (es) => es,
        // El friendlyError real usa el detalle del servidor cuando existe; el
        // stub prioriza serverError para poder assertar el motivo concreto.
        friendlyError: (error) => String(error?.serverError ?? error?.message ?? error),
        UI_LANG: "es",
        effortLevels: ["low", "high"],
        modelPolicies: ["required", "preferred"],
        state: state || { version: 1, roles: {}, subagents: { agents: {} } },
        savedRouting: { version: 1, roles: {}, subagents: { agents: {} } },
        dirty,
        routers,
        routersRevision,
        // routersUndos vive en client-core en la página real; el harness lo siembra.
        routersUndos,
        routingRevision: "absent",
        // modalChrome vive en client-actions; stub que captura el modal (#119).
        modalChrome: () => {
            const modal = makeNode("div");
            modals.push(modal);
            return { modal, detach() { modal.dataset.detached = "1"; } };
        },
    };
    sandbox.post = async (path, body) => {
        posts.push({ path, body });
        const response = await fetchImpl(path, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: JSON.stringify(body || {}),
        });
        if (!response.ok) {
            const error = new Error("HTTP " + response.status);
            error.status = response.status;
            try {
                const payload = await response.json();
                if (payload && typeof payload.error === "string") {
                    error.serverError = payload.error;
                    error.payload = payload;
                }
            } catch (_) { /* sin cuerpo JSON */ }
            throw error;
        }
        return response.json();
    };

    createContext(sandbox);
    runInContext(CLIENT_ROUTERS, sandbox);

    return {
        sandbox,
        posts,
        get status() { return statusNode.textContent; },
        get tone() { return statusNode.dataset.tone ?? ""; },
        get undoText() { return undoNode.textContent; },
        get undoCount() { return undoNode.dataset.undos; },
        get undos() { return sandbox.routersUndos; },
        get routers() { return sandbox.routers; },
        get routersRevision() { return sandbox.routersRevision; },
        get state() { return sandbox.state; },
        get savedRouting() { return sandbox.savedRouting; },
        get dirty() { return sandbox.dirty; },
        get modalCount() { return modals.length; },
        setDraft(draft) { sandbox.routerEditorDraft = draft; },
        renderRouters: () => sandbox.renderRouters(),
        doSaveRouter: (originalName) => sandbox.doSaveRouter(originalName),
        doUndoRouters: () => sandbox.doUndoRouters(),
        doDeleteRouter: (name) => sandbox.doDeleteRouter(name),
        doApplyRouter: (name) => sandbox.doApplyRouter(name),
    };
}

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
    subagentSettingsFail = true;
    try {
        const before = await serverSnapshot();
        const client = mountRoutersClient({ routersRevision: before.revision });
        await client.doApplyRouter("pin-router");
        assert.equal(client.posts[0].path, "/routers/apply");
        assert.equal(client.state.roles.plan.model, "custom/think", "el routing persistió igual (200, no 500)");
        assert.equal(client.tone, "warn");
        assert.match(client.status, /aplicado/);
        assert.match(client.status, /Guardado, pero no se pudo aplicar a la sesión activa/);
    } finally {
        subagentSettingsFail = false;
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

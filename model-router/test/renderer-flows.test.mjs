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
//
// Issue #165: además de la sección CLIENT_ROUTERS se montan CLIENT_CORE +
// CLIENT_ACTIONS (configuración y core del canvas: guardado, conflicto 412,
// descarte, idioma UI_LANG, reset a defaults, refresco de catálogo y el
// degradado #120 en inglés) contra el mismo servidor loopback real.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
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
const { CLIENT_CORE } = await import("../renderer/client-core.mjs");
const { CLIENT_ACTIONS } = await import("../renderer/client-actions.mjs");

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
        attrs: {},
        parentNode: null,
        append() {
            for (const item of Array.prototype.flat.call(arguments)) {
                if (item) {
                    item.parentNode = this;
                    this.children.push(item);
                }
            }
        },
        // Issue #236: como en el DOM real, los hijos retirados quedan desconectados.
        replaceChildren() { for (const c of this.children) c.parentNode = null; this.children = []; },
        removeChild(child) { this.children = this.children.filter((c) => c !== child); if (child && child.parentNode === this) child.parentNode = null; },
        setAttribute(name, value) { this.attrs[name] = String(value); },
        getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
        addEventListener() {},
        removeEventListener() {},
        focus() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        closest() { return null; },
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
        // modalChrome vive en client-modal.mjs; stub que captura el modal (#119).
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
        applyBroadcast: (data) => sandbox.applyBroadcastRoutersUndos(data),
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

// --- Issue #165: flujos de configuración/core (CLIENT_CORE + CLIENT_ACTIONS) ---
//
// El término «client-config» de la issue no existe como módulo: la config del
// canvas vive repartida entre CLIENT_CORE (idioma UI_LANG, estado, filtros) y
// CLIENT_ACTIONS (guardar/reset/descartar/deshacer/refrescos). Aquí se montan
// ambos concatenados sobre un DOM de juguete, con fetch apuntando al servidor
// real y los render* de los módulos no montados (catalog/bench/scene/guide/
// routers) neutralizados: lo que se prueba es el round-trip de estado con el
// servidor, no el pintado de esas pestañas.

const noop = function () {};

function walkButtons(node, out = []) {
    for (const child of node.children || []) {
        if (child.tag === "button") out.push(child);
        walkButtons(child, out);
    }
    return out;
}

/**
 * Monta el core del canvas (CORE + ACTIONS concatenados, como en el HTML real)
 * sobre el servidor loopback. Devuelve el sandbox, el registro de peticiones
 * y getters de conveniencia para las aserciones.
 */
function mountCoreClient(boot, { uiLang = "es" } = {}) {
    const requests = [];
    const nodes = new Map();
    const body = makeNode("body");
    const htmlAttrs = {};
    const storage = {};

    async function fetchImpl(path, init) {
        let parsed = null;
        if (init && init.body) {
            try { parsed = JSON.parse(init.body); } catch (_) { parsed = String(init.body); }
        }
        requests.push({ path: String(path), method: (init && init.method) || "GET", body: parsed });
        return fetch(new URL(path, base()), init);
    }

    const sandbox = {
        fetch: fetchImpl,
        console,
        BOOT: boot,
        UI_LANG: uiLang,
        document: {
            getElementById: (id) => {
                if (!nodes.has(id)) nodes.set(id, makeNode("div"));
                return nodes.get(id);
            },
            createElement: (tag) => makeNode(tag),
            createElementNS: (_ns, tag) => makeNode(tag),
            createTextNode: (text) => ({ tag: "#text", textContent: String(text), children: [] }),
            documentElement: {
                setAttribute: (name, value) => { htmlAttrs[name] = String(value); },
                getAttribute: (name) => (name in htmlAttrs ? htmlAttrs[name] : null),
            },
            body,
            addEventListener: noop,
            removeEventListener: noop,
            querySelector: () => null,
            querySelectorAll: () => [],
            activeElement: null,
        },
        localStorage: {
            getItem: (key) => (key in storage ? storage[key] : null),
            setItem: (key, value) => { storage[key] = String(value); },
        },
        navigator: { language: uiLang },
        window: { addEventListener: noop },
        // Globals del módulo de escena que CLIENT_ACTIONS lee sin montar client-scene.
        three: null,
        sceneSignature: null,
        ensureScene: noop,
        disposeScene: noop,
        // Render* de los módulos no montados (el renderAll del boot los llama).
        renderRoles: noop,
        renderSubagents: noop,
        renderRoutingDefs: noop,
        renderRouters: noop,
        wireRoutersTab: noop,
        renderCatalog: noop,
        renderCatalogDefs: noop,
        renderProviderLabelsEditor: noop,
        renderRecommendations: noop,
        renderProfile: noop,
        renderScatter: noop,
        renderBenchTable: noop,
        renderBenchMeta: noop,
        renderSceneLegend: noop,
        renderGuide: noop,
        renderSources: noop,
    };
    createContext(sandbox);
    runInContext(CLIENT_CORE + "\n" + CLIENT_ACTIONS, sandbox);
    // A partir del boot, cada re-render cuenta (el DOM de juguete no se pinta).
    let renders = 0;
    sandbox.renderAll = () => { renders += 1; };

    const status = () => nodes.get("status") || { textContent: "", dataset: {} };
    const catalogStatusNode = () => nodes.get("catalogRefreshStatus") || { textContent: "", dataset: {} };
    return {
        sandbox,
        requests,
        posts: () => requests.filter((r) => r.method === "POST"),
        node: (id) => nodes.get(id),
        get status() { return status().textContent || ""; },
        get tone() { return status().dataset.tone || ""; },
        get catalogStatus() { return catalogStatusNode().textContent || ""; },
        get catalogTone() { return catalogStatusNode().dataset.tone || ""; },
        get modalCount() { return body.children.length; },
        get lang() { return sandbox.UI_LANG; },
        get htmlLang() { return htmlAttrs; },
        get storage() { return storage; },
        get renders() { return renders; },
        modalButtonTexts() { return body.children.flatMap((back) => walkButtons(back).map((b) => b.textContent)); },
        clickModalButton(text) {
            for (const back of body.children) {
                const button = walkButtons(back).find((b) => b.textContent === text);
                if (button) { button.onclick(); return button; }
            }
            throw new Error(`botón «${text}» no encontrado en los modales abiertos`);
        },
        clickLangToggle() {
            const btn = nodes.get("langToggle");
            if (!btn || typeof btn.onclick !== "function") throw new Error("langToggle sin onclick");
            btn.onclick();
        },
        doSave: (force) => sandbox.doSave(force),
        doReset: () => sandbox.doReset(),
        doUndo: () => sandbox.doUndo(),
        refreshCatalog: () => sandbox.refreshCatalog(),
        refreshData: () => sandbox.refreshData(),
        markDirty: () => sandbox.markDirty(),
    };
}

/** BOOT fresco leído del servidor: cada test parte del estado real en disco. */
async function bootCore() {
    const payload = await (await fetch(`${base()}routing`)).json();
    return {
        routing: payload.routing,
        catalog: stubCatalog,
        catalogDiagnostics: {},
        benchmarks: { rows: [], meta: {}, source: "none" },
        effortLevels: ["low", "medium", "high"],
        subagentTypes: ["explore", "task"],
        modelPolicies: ["required", "preferred"],
        routerToken: entry.token,
        routingRevision: payload.revision,
        routers: [],
        routersRevision: "absent",
    };
}

const routingFromDisk = async () => (await (await fetch(`${base()}routing`)).json()).routing;
const revisionFromDisk = async () => (await (await fetch(`${base()}routing`)).json()).revision;

// Los onclick de los modales lanzan handlers async sin promesa visible:
// se sondea la condición con timeout corto.
async function until(condition, message) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await condition()) return;
        await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    throw new Error(message || "la condición nunca llegó a ser verdadera");
}

test("core: guardar la configuración sincroniza estado, revisión, disco y la barra de deshacer", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    const current = boot.routing.roles && boot.routing.roles.plan && boot.routing.roles.plan.model;
    const chosen = ["custom/flash", "custom/think", "custom/plan"].find((id) => id !== current);
    client.sandbox.state.roles.plan = { model: chosen, effort: "high" };
    client.markDirty();
    assert.match(client.status, /Hay cambios sin guardar/);
    assert.equal(client.tone, "warn");
    await client.doSave(false);
    const saved = client.posts()[0];
    assert.equal(saved.path, "/routing");
    assert.equal(saved.body.baseRevision, boot.routingRevision, "el guardado manda su baseRevision (#102)");
    assert.equal(saved.body.roles.plan.model, chosen);
    assert.match(client.status, /Guardado y aplicado a la sesión/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.dirty, false);
    assert.deepEqual(plain(client.sandbox.savedRouting), plain(client.sandbox.state), "tras guardar, savedRouting == state");
    const disk = await routingFromDisk();
    assert.equal(disk.roles.plan.model, chosen, "el servidor persistió el cambio");
    assert.equal(client.sandbox.routingRevision, await revisionFromDisk(), "la revisión adoptada es la del disco");
    assert.equal(client.renders, 1, "el guardado re-renderiza una vez");
    const labels = walkButtons(client.node("status")).map((b) => b.textContent);
    assert.ok(labels.includes("Deshacer último cambio"), "la barra ofrece deshacer el guardado");
    assert.ok(labels.includes("✕"), "el aviso se puede ocultar con ✕");
});

test("core: un pin por subagente viaja en el guardado del canvas y se persiste en el servidor", async () => {
    // UI-boundary complement to scripts/e2e.mjs flow 11 (raw HTTP): proves the
    // renderer's doSave (cloneConfig of the whole state) actually carries a
    // per-subagent pin to POST /routing and that the server persists it. Role
    // pins are covered by the previous test; subagent pins were not sent from a
    // mounted client before this (issue #335).
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    assert.equal(boot.routing.subagents?.agents?.["e2e-pin"], undefined, "el agente único no existe antes de fijarlo");

    const PIN_MODEL = "custom/think"; // exists in stubCatalog, so no model-healing
    client.sandbox.state.subagents = client.sandbox.state.subagents || { agents: {} };
    client.sandbox.state.subagents.agents = client.sandbox.state.subagents.agents || {};
    client.sandbox.state.subagents.agents["e2e-pin"] = { model: PIN_MODEL, effortLevel: "high", modelPolicy: "required" };
    client.markDirty();
    assert.match(client.status, /Hay cambios sin guardar/);

    await client.doSave(false);
    const saved = client.posts().find((p) => p.path === "/routing");
    assert.ok(saved, "el guardado hace POST /routing");
    assert.equal(saved.body.subagents?.agents?.["e2e-pin"]?.model, PIN_MODEL, "doSave manda el pin por subagente al servidor");
    assert.equal(saved.body.subagents?.agents?.["e2e-pin"]?.modelPolicy, "required", "modelPolicy viaja con el pin");
    assert.match(client.status, /Guardado y aplicado a la sesión/, "el guardado se reporta como aplicado");

    // The server persisted the pin; a fresh read (the disk, via GET) honors it.
    const disk = await routingFromDisk();
    assert.equal(disk.subagents?.agents?.["e2e-pin"]?.model, PIN_MODEL, "el servidor persistió el pin por subagente");
    assert.equal(disk.subagents?.agents?.["e2e-pin"]?.modelPolicy, "required", "la política exigente sobrevive al round-trip");
    assert.deepEqual(plain(client.sandbox.savedRouting), plain(client.sandbox.state), "tras guardar, savedRouting == state (incluye el pin)");
});

test("core: un 412 al guardar adopta la revisión del servidor y el modal permite descartar", async () => {
    const stale = await (await fetch(`${base()}routing`)).json();
    // «Otra ventana» escribe primero, sin pasar por el cliente montado.
    const other = plain(stale.routing);
    other.roles.plan = { model: "custom/think", effort: "high" };
    const external = await fetch(`${base()}routing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(other),
    });
    assert.equal(external.status, 200);
    const moved = await (await fetch(`${base()}routing`)).json();
    assert.notEqual(moved.revision, stale.revision, "el guardado externo movió la revisión");

    const boot = await bootCore();
    boot.routing = stale.routing;
    boot.routingRevision = stale.revision;
    const client = mountCoreClient(boot);
    client.sandbox.state.roles.plan = { model: "custom/flash", effort: "low" };
    await client.doSave(false);
    assert.equal(client.posts().length, 1);
    assert.equal(client.posts()[0].body.baseRevision, stale.revision, "manda la revisión rancia a propósito");
    assert.match(client.status, /Conflicto: otra ventana guardó antes/);
    assert.equal(client.tone, "err");
    assert.equal(client.modalCount, 1, "se abre exactamente un modal de conflicto");
    assert.ok(client.modalButtonTexts().includes("Sobrescribir de todas formas"));
    assert.equal(client.sandbox.routingRevision, moved.revision, "el 412 entrega la revisión real y se adopta");
    assert.deepEqual(plain(client.sandbox.savedRouting), plain(moved.routing));
    assert.equal(client.sandbox.state.roles.plan.model, "custom/flash", "el estado en pantalla se conserva hasta elegir");

    client.clickModalButton("Descartar mis cambios");
    await until(async () => /descartados/i.test(client.status), "discardPending nunca escribió el status");
    assert.equal(client.modalCount, 0, "descartar cierra el modal");
    assert.match(client.status, /Cambios locales descartados/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.dirty, false);
    assert.deepEqual(plain(client.sandbox.state), plain(moved.routing), "descartar recarga lo guardado en el servidor");
    assert.equal(client.posts().length, 1, "descartar solo hace un GET: no escribe en disco");
});

test("config: el toggle de idioma cambia UI_LANG, persiste mr-lang y traduce los textos dinámicos", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    assert.equal(client.lang, "es");
    assert.equal(client.sandbox.TIER_LABEL.low, "bajo");
    client.markDirty();
    assert.match(client.status, /Hay cambios sin guardar/);
    assert.equal(client.tone, "warn");
    client.clickLangToggle();
    assert.equal(client.lang, "en", "setLang actualiza el global UI_LANG");
    assert.equal(client.storage["mr-lang"], "en", "el idioma se persiste en localStorage «mr-lang»");
    assert.equal(client.htmlLang["data-lang"], "en");
    assert.equal(client.htmlLang.lang, "en");
    assert.equal(client.sandbox.TIER_LABEL.low, "low", "los langRefreshers recomponen TIER_LABEL");
    client.markDirty();
    assert.match(client.status, /Unsaved changes/);
    assert.ok(client.renders >= 1, "el toggle re-renderiza para traducir lo dinámico");
    client.clickLangToggle();
    assert.equal(client.lang, "es");
    assert.equal(client.sandbox.TIER_LABEL.low, "bajo");
    assert.equal(client.posts().length, 0, "cambiar de idioma no escribe nada en disco");
});

test("config: restaurar valores por defecto abre el modal de revisión y solo escribe al confirmar", async () => {
    const boot = await bootCore();
    const defaults = (await (await fetch(`${base()}defaults`)).json()).routing;
    const client = mountCoreClient(boot);
    // Garantizar un diff real state↔defaults pase lo que pase en el disco.
    const chosen = ["custom/flash", "custom/think", "custom/plan"]
        .find((id) => id !== (defaults.roles && defaults.roles.plan && defaults.roles.plan.model));
    client.sandbox.state.roles.plan = { model: chosen, effort: "high" };
    await client.doSave(false);
    const diskBeforeReset = await routingFromDisk();
    assert.equal(diskBeforeReset.roles.plan.model, chosen);
    const revisionBeforeReset = client.sandbox.routingRevision;

    await client.doReset();
    assert.ok(client.modalButtonTexts().includes("Restaurar"), "el modal de reset usa el texto «Restaurar»");
    assert.equal(client.modalCount, 1);
    assert.equal(client.posts().length, 1, "sin confirmar no hay /reset: solo se grabó el guardado previo");
    client.clickModalButton("Restaurar");
    await until(async () => /restaurados/i.test(client.status), "confirmar el reset nunca escribió el status");
    assert.equal(client.modalCount, 0, "confirmar cierra el modal");
    assert.deepEqual(client.posts().map((p) => p.path), ["/routing", "/reset"]);
    assert.equal(client.posts()[1].body.baseRevision, revisionBeforeReset, "el reset también protege contrawrites (#102)");
    assert.match(client.status, /Valores por defecto restaurados/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.dirty, false);
    assert.deepEqual(plain(client.sandbox.state), plain(defaults));
    assert.deepEqual(plain(await routingFromDisk()), plain(defaults), "el disco quedó en los valores por defecto");
});

test("core: refreshCatálogo distingue respaldo de directo y refreshData actualiza catálogo y datos", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    await client.refreshCatalog();
    assert.match(client.catalogStatus, /solo hay disponible el catálogo de respaldo/);
    assert.equal(client.catalogTone, "warn", "el catálogo de respaldo se avisa, no se vende como éxito");
    assert.deepEqual(plain(client.sandbox.catalog), plain(stubCatalog.providers));
    stubCatalog.source = "live";
    try {
        await client.refreshCatalog();
        assert.match(client.catalogStatus, /Lista de modelos actualizada/);
        assert.equal(client.catalogTone, "ok");
        assert.equal(client.sandbox.catalogSnapshot.source, "live", "el snapshot del cliente se refresca");
    } finally {
        stubCatalog.source = "fallback";
    }
    await client.refreshData();
    assert.match(client.status, /Datos actualizados/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.benchSource, "none");
    const paths = client.requests.map((r) => r.path.split("?")[0]);
    assert.ok(paths.includes("/catalog") && paths.includes("/data"), "ambos extremos de datos se piden al servidor");
    assert.equal(client.posts().length, 0, "refrescar es de solo lectura");
});

test("inter-módulos: un guardado degradado (#120) deja el cliente usable para el undo posterior, en inglés (#142)", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot, { uiLang: "en" });
    const current = boot.routing.roles && boot.routing.roles.plan && boot.routing.roles.plan.model;
    const chosen = ["custom/flash", "custom/think", "custom/plan"].find((id) => id !== current);
    subagentSettingsFail = true;
    try {
        client.sandbox.state.roles.plan = { model: chosen, effort: "high" };
        client.markDirty();
        await client.doSave(false);
        assert.equal(client.posts()[0].path, "/routing");
        assert.match(client.status, /Saved, but it couldn't be applied to the active session/);
        assert.equal(client.tone, "warn", "el degradado se muestra en warn, no como éxito");
        const diskAfterSave = await (await fetch(`${base()}routing`)).json();
        assert.equal(client.sandbox.routingRevision, diskAfterSave.revision, "el 200 degradado entrega revisión fresca: el cliente no queda rancio (#142)");
        assert.equal(client.sandbox.state.roles.plan.model, chosen, "el cambio sí persistió a pesar del apply fallido");
        assert.equal(client.sandbox.dirty, false);
    } finally {
        subagentSettingsFail = false;
    }
    await client.doUndo();
    assert.deepEqual(client.posts().map((p) => p.path), ["/routing", "/undo"]);
    assert.match(client.status, /Last change undone/);
    assert.equal(client.tone, "ok");
    const diskAfterUndo = await routingFromDisk();
    assert.equal(diskAfterUndo.roles.plan.model, current, "el undo revierte el guardado degradado");
    assert.equal(client.sandbox.routingRevision, await revisionFromDisk());
    assert.equal(client.sandbox.state.roles.plan.model, current);
});

// --- Issue #181: el chip de undo se sincroniza entre pestañas vía broadcast SSE ---
//
// «Pestaña A» muta los routers con llamadas HTTP directas al servidor real (sin
// montar un cliente, para que su propio chip no se entere). «Pestaña B» es un
// cliente montado que NO recibe la respuesta de ese POST: solo el frame SSE que
// el servidor emite tras la mutación. Se captura el frame escribiendo en un
// sink falso añadido a entry.clients (broadcastRouting recorre ese Set) y se
// aplica con applyBroadcast, que es lo que invoca el handler de EventSource.
test("el broadcast SSE sincroniza el chip de undo en otra pestaña (#181)", async () => {
    // Deja la pila de snapshots a cero para partir de un chip conocido.
    let resetGuard = 0;
    while ((await serverSnapshot()).undos > 0 && resetGuard < 20) {
        await fetch(`${base()}routers/undo`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: "{}",
        });
        resetGuard += 1;
    }
    assert.equal((await serverSnapshot()).undos, 0, "pila vacía antes del flujo");

    const captured = [];
    const sink = { write: (payload) => captured.push(String(payload)), destroy() {} };
    entry.clients.add(sink);
    try {
        const routers = mountRoutersClient({ routersUndos: 0 });
        routers.renderRouters();
        assert.equal(routers.undoCount, "0");
        assert.match(routers.undoText, /^No queda ningún snapshot que deshacer$/);

        const parseFrames = () => {
            const out = [];
            for (const frame of captured) {
                const m = /^event: routing\ndata: ([\s\S]*)\n\n$/.exec(frame);
                if (m) out.push(JSON.parse(m[1]));
            }
            return out;
        };
        const latestDepth = () => {
            const frames = parseFrames();
            return frames.length ? frames[frames.length - 1].routersUndos : undefined;
        };
        const postRouter = async (path, body) => {
            const res = await fetch(`${base()}${path}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                body: JSON.stringify(body),
            });
            assert.ok(res.ok, `${path} respondió ${res.status}`);
            return res.json();
        };

        // Guardado remoto (pestaña A): empuja el primer nivel de la pila.
        captured.length = 0;
        const saved = await postRouter("routers/save", {
            name: "sync-chip",
            version: 1,
            switching: "manual",
            routes: [{ name: "cheap-docs", models: ["custom/flash"] }],
            baseRevision: (await serverSnapshot()).revision,
        });
        assert.equal(saved.undos, 1, "la respuesta del save lleva la profundidad nueva");
        assert.equal(latestDepth(), 1, "el broadcast propaga routersUndos=1");
        routers.applyBroadcast(parseFrames().at(-1));
        assert.equal(routers.undoCount, "1", "la pestaña B refleja el undo disponible remoto");
        assert.match(routers.undoText, /^Deshacer disponible: 1$/);

        // Undo remoto: la pila vuelve a cero y el chip debe bajar.
        captured.length = 0;
        const undone = await postRouter("routers/undo", {});
        assert.equal(undone.undos, 0, "el undo vacía la pila");
        assert.equal(latestDepth(), 0, "el broadcast propaga routersUndos=0");
        routers.applyBroadcast(parseFrames().at(-1));
        assert.equal(routers.undoCount, "0");
        assert.match(routers.undoText, /^No queda ningún snapshot que deshacer$/);

        // Un frame sin routersUndos (routing-only) no debe pisar el valor conocido.
        routers.applyBroadcast({ routing: {}, revision: "absent" });
        assert.equal(routers.undoCount, "0", "un frame sin profundidad conserva la última conocida");
    } finally {
        entry.clients.delete(sink);
    }
    const cleaned = await serverSnapshot();
    assert.equal(cleaned.undos, 0, "el flujo deja la pila vacía para los demás tests");
    assert.ok(!cleaned.names.includes("sync-chip"), "el router creado se deshace al final");
});

test("core: los chips del filtro de modelos salen de isPicked, definido en el propio core (#176)", async () => {
    const boot = await bootCore();
    // El boot ya no puede apoyarse en un isPicked inyectado desde el harness:
    // sin la definición del core, renderFilterBar lanza ReferenceError y el
    // montaje revienta justo aquí.
    const client = mountCoreClient(boot);
    const nodeText = (node) => (node.tag === "#text"
        ? String(node.textContent)
        : (node.children || []).map(nodeText).join(""));
    const chips = () => walkButtons(client.node("modelFilter"))
        .map((b) => ({ label: nodeText(b), pressed: b.attrs["aria-pressed"] }))
        .sort((a, b) => a.label.localeCompare(b.label));
    assert.deepEqual(chips(), [
        { label: "Flash", pressed: "true" },
        { label: "Plan", pressed: "true" },
        { label: "Think", pressed: "true" },
    ], "sin filtro de picks todos los modelos visibles están picked");

    const flash = chips().find((c) => c.label === "Flash");
    const flashButton = walkButtons(client.node("modelFilter")).find((b) => nodeText(b) === "Flash");
    assert.ok(flash && flashButton);
    flashButton.onclick();
    assert.deepEqual(Object.keys(client.sandbox.filters.picked).sort(), ["customplan", "customthink"],
        "togglePick siembra el set con lo visible y retira solo el modelo pulsado");
    assert.deepEqual(chips(), [
        { label: "Plan", pressed: "true" },
        { label: "Think", pressed: "true" },
    ], "el chip retirado deja de renderizarse y los demás siguen presionados");
});

// --- Issue #194: el timer de reconexión SSE se cancela al cerrar la página ----
// El backoff de #177 deja un setTimeout pendiente que sobrevivía al cierre del
// panel. Se corta el bloque SSE real del string embebido en CLIENT_ACTIONS (no
// es una copia) y se ejecuta en un `vm` con spies de timers, EventSource y
// window.addEventListener: así se comprueba que pagehide/unload cancelan el
// temporizador y cierran la fuente, que la operación es idempotente y que un
// onerror tardío ya no rearma nada.
const SSE_BLOCK_START = CLIENT_ACTIONS.indexOf("// Issue #177");
assert.ok(SSE_BLOCK_START >= 0, "el bloque SSE de #177 debe estar en CLIENT_ACTIONS");
const SSE_CLIENT_CODE = CLIENT_ACTIONS.slice(SSE_BLOCK_START);

function mountSseClient() {
    const state = { sources: [], scheduled: [], cleared: [], closedCount: 0, listeners: {} };
    // Issue #214: receptáculo del banner y nodos creados por el cliente.
    const hostNode = makeNode("div");
    const createdNodes = [];
    function EventSourceStub(url) {
        this.url = url;
        this.readyState = 0; // CONNECTING
        this.onopen = null;
        this.onerror = null;
        this._listeners = {};
        this.closed = false;
        state.sources.push(this);
    }
    EventSourceStub.CONNECTING = 0;
    EventSourceStub.OPEN = 1;
    EventSourceStub.CLOSED = 2;
    EventSourceStub.prototype.addEventListener = function (type, fn) { this._listeners[type] = fn; };
    EventSourceStub.prototype.close = function () {
        if (!this.closed) { this.closed = true; state.closedCount += 1; }
    };
    const sandbox = {
        EventSource: EventSourceStub,
        setTimeout: (fn, ms) => {
            const id = state.scheduled.length + 1;
            state.scheduled.push({ id, fn, ms, cancelled: false });
            return id;
        },
        clearTimeout: (id) => {
            state.cleared.push(id);
            const timer = state.scheduled.find((entry) => entry.id === id);
            if (timer) timer.cancelled = true;
        },
        window: {
            addEventListener: (type, fn) => { state.listeners[type] = fn; },
        },
        // Globals que lee el bloque SSE: inertes para estos tests.
        ROUTER_TOKEN: "test-token", // requerido por sseUrl() desde #197
        dirty: false,
        state: null,
        savedRouting: null,
        routingRevision: "",
        cloneConfig: (value) => value,
        renderAll: () => {},
        console,
        // Issue #214: el aviso por token rancio usa document + la guia del path
        // fetch (L/friendlyError). Stub minimo con nodos observables.
        document: {
            body: hostNode,
            createElement: (tag) => {
                const node = makeNode(tag);
                createdNodes.push(node);
                return node;
            },
            // Issue #236: como en un documento real, solo se resuelven nodos vivos.
            getElementById: (id) => {
                const node = createdNodes.find((n) => n.id === id) || null;
                if (!node) return null;
                let cur = node;
                while (cur.parentNode) cur = cur.parentNode;
                return cur === hostNode ? node : null;
            },
            // Issue #236: el banner se busca tambien por marcador de atributo,
            // para barrer nodos obsoletos o duplicados que getElementById no
            // devuelva (el id pudo ser reasignado por otro componente).
            querySelectorAll: (selector) => {
                if (selector !== "[data-sse-stale-banner]") return [];
                const connected = (node) => {
                    let cur = node;
                    while (cur.parentNode) cur = cur.parentNode;
                    return cur === hostNode;
                };
                return createdNodes.filter((node) =>
                    node.getAttribute("data-sse-stale-banner") !== null && connected(node));
            },
        },
        L: (es) => es,
        friendlyError: (error) =>
            "El servidor rechazó la petición (HTTP " + error.status + ", token caducado o no válido). " +
            "Reabre el panel para obtener un token nuevo y repite la acción.",
    };
    createContext(sandbox);
    runInContext(SSE_CLIENT_CODE, sandbox);

    const pending = () => state.scheduled.filter((timer) => !timer.cancelled && !timer.fired);
    const fire = (type, event) => {
        assert.ok(typeof state.listeners[type] === "function", `el cliente no registró el handler de ${type}`);
        state.listeners[type](event || {});
    };
    // Simula el rechazo fatal del servidor (#177): CLOSED + onerror, que arma el
    // timer de backoff. Se deja pendiente: así se puede cerrar la página con el
    // temporizador en el aire, que es justo el leak de #194.
    const armReconnect = () => {
        const source = state.sources[state.sources.length - 1];
        source.readyState = EventSourceStub.CLOSED;
        source.onerror();
        return source;
    };
    // Ejecuta el timer pendiente (el disparo real del backoff abre la fuente).
    const drainReconnect = () => {
        const timer = pending()[0];
        assert.ok(timer, "no hay ningún timer de reconexión que drenar");
        timer.fired = true;
        timer.fn();
        return timer;
    };
    const fatalRejection = () => {
        const source = armReconnect();
        drainReconnect();
        return source;
    };
    return { sandbox, state, EventSource: EventSourceStub, pending, fire, armReconnect, drainReconnect, fatalRejection, hostNode, createdNodes };
}

test("sse: el cliente del canvas queda listo para los handlers de ciclo de vida (#194)", () => {
    const client = mountSseClient();
    assert.equal(client.state.sources.length, 1, "el arranque abre la primera fuente SSE");
    assert.deepEqual(Object.keys(client.state.listeners).sort(), ["pagehide", "pageshow", "unload"],
        "connectEvents registra pagehide, pageshow y unload");
    assert.equal(client.pending().length, 0, "sin errores no hay timers de reconexión pendientes");
});

test("sse: pagehide cancela el timer de reconexión pendiente (#194)", () => {
    const client = mountSseClient();
    const rejected = client.armReconnect();
    assert.equal(client.state.sources.length, 1, "con el timer pendiente no se ha abierto otra fuente");
    const pending = client.pending();
    assert.equal(pending.length, 1, "el rechazo dejó un timer de reconexión en el aire");
    assert.ok(rejected.closed, "el onerror cerró la fuente rechazada");
    const clearedBefore = client.state.cleared.length;

    client.fire("pagehide");
    assert.equal(client.pending().length, 0, "pagehide canceló el timer pendiente");
    assert.equal(client.state.cleared.length, clearedBefore + 1, "se invocó clearTimeout");
    assert.equal(client.state.cleared[client.state.cleared.length - 1], pending[0].id,
        "se canceló exactamente el id del backoff");
    assert.equal(client.state.sources.length, 1, "el cierre no reabre el stream");
});

test("sse: pagehide cierra la fuente viva y unload respalda sin duplicar el cierre (#194)", () => {
    const client = mountSseClient();
    client.fatalRejection();
    assert.equal(client.state.sources.length, 2, "el backoff reabrió tras el rechazo");
    assert.equal(client.pending().length, 0, "la fuente viva está conectada, sin timer en el aire");

    client.fire("pagehide");
    assert.ok(client.state.sources[1].closed, "pagehide cierra la fuente viva");
    const closedAfterPagehide = client.state.closedCount;

    // unload puede llegar después del pagehide en el mismo cierre de página.
    client.fire("unload");
    client.fire("unload");
    assert.equal(client.state.closedCount, closedAfterPagehide, "el cierre repetido no cierra dos veces");
    assert.equal(client.state.sources.length, 2, "pagehide/unload no reabren la fuente");
    assert.equal(client.pending().length, 0, "ningún timer sobrevive al cierre");
});

test("sse: unload a secas (navegador sin pagehide) también cancela el timer (#194)", () => {
    const client = mountSseClient();
    client.armReconnect();
    assert.equal(client.pending().length, 1);
    client.fire("unload");
    assert.equal(client.pending().length, 0, "unload cancela el backoff pendiente");
});

test("sse: tras el cierre de página un onerror tardío no rearma el backoff (#194)", () => {
    const client = mountSseClient();
    client.fatalRejection();
    client.fire("pagehide");
    assert.equal(client.pending().length, 0);

    // La fuente viva puede disparar onerror mientras la página se destruye.
    const live = client.state.sources[client.state.sources.length - 1];
    live.readyState = client.EventSource.CLOSED;
    live.onerror();
    assert.equal(client.pending().length, 0, "no se programa una reconexión tras pagehide");
    assert.equal(client.state.sources.length, 2, "tampoco se abre una fuente nueva");
});

test("sse: pageshow persistido reabre el stream y el no persistido no (#194)", () => {
    const client = mountSseClient();
    client.fatalRejection();
    client.fire("pagehide");
    assert.equal(client.state.sources.length, 2);

    // Restauración desde bfcache: el navegador ya cerró la fuente, hay que reabrir.
    client.fire("pageshow", { persisted: true });
    assert.equal(client.state.sources.length, 3, "pageshow persisted reabre el SSE");
    assert.equal(client.state.sources[2].readyState, client.EventSource.CONNECTING);

    // Un pageshow ordinario (navegación normal) no debe duplicar conexiones.
    client.fire("pageshow", { persisted: false });
    client.fire("pageshow");
    assert.equal(client.state.sources.length, 3, "solo el pageshow persistido reabre el stream");
});

// ---- Issue #214: SSE stale-token handling ----
// Tras un restart del servidor el token de la URL queda rancio y cada
// reconexión del backoff (#177) vuelve a un CLOSED fatal para siempre. El
// cliente debe rendirse tras SSE_GIVE_UP_AFTER_FAILURES rechazos consecutivos,
// avisar una sola vez con la guía del path fetch y no seguir reintentando.

test("sse: el contador de rechazos incrementa y el backoff sigue hasta el umbral (#214)", () => {
    const client = mountSseClient();
    assert.equal(client.sandbox.SSE_GIVE_UP_AFTER_FAILURES, 5);
    // Rechazos 1..4: cada uno programa el siguiente retardo exponencial y
    // todavía no hay banner (el umbral es el quinto rechazo consecutivo).
    const delays = [1000, 2000, 4000, 8000];
    for (let i = 0; i < delays.length; i += 1) {
        client.armReconnect();
        const timers = client.pending();
        assert.equal(timers.length, 1, `el rechazo ${i + 1} programa un reintento`);
        assert.equal(timers[0].ms, delays[i], `el rechazo ${i + 1} usa el backoff exponencial`);
        assert.equal(client.createdNodes.length, 0, "todavía no se creó ningún banner");
        client.drainReconnect();
    }
    assert.equal(client.state.sources.length, 5, "cuatro reintentos tras el arranque");
});

test("sse: tras 5 rechazos consecutivos se rinde, avisa una sola vez y no reabre (#214)", () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) client.fatalRejection();
    // Quinto rechazo consecutivo: adiós al bucle infinito de token rancio.
    client.armReconnect();
    assert.equal(client.pending().length, 0, "no se programa un sexto reintento");
    assert.equal(client.state.sources.length, 5, "no se abre una fuente nueva al rendirse");
    assert.equal(client.createdNodes.length, 1, "el aviso aparece una sola vez");
    const banner = client.hostNode.children[0];
    assert.equal(banner.id, "sseStaleBanner");
    assert.equal(banner.className, "banner");
    assert.equal(banner.getAttribute("role"), "alert");
    assert.match(banner.textContent, /Reabre el panel/, "reutiliza la guía del path 401/403");
    assert.doesNotMatch(banner.textContent, /test-token/, "el token nunca aparece en el aviso");
    assert.equal(client.sandbox.sseStaleBannerShown, true);
    // Errores tardíos de fuentes viejas no duplican el aviso ni rearman el bucle.
    const extra = client.state.sources[0];
    extra.readyState = client.EventSource.CLOSED;
    extra.onerror();
    assert.equal(client.createdNodes.length, 1, "el banner no se duplica");
    assert.equal(client.pending().length, 0, "seguimos sin reintentos en el aire");
});

test("sse: una apertura correcta rearma el contador y oculta el aviso (#214)", () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) client.fatalRejection();
    client.armReconnect(); // quinto rechazo => banner visible, cliente rendido
    assert.equal(client.hostNode.children.length, 1);

    // Regreso desde bfcache: reabre el stream y quita el aviso.
    client.fire("pageshow", { persisted: true });
    assert.equal(client.hostNode.children.length, 0, "pageshow persisted oculta el banner");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
    const revived = client.state.sources[client.state.sources.length - 1];
    assert.equal(revived.readyState, client.EventSource.CONNECTING);

    // El servidor vuelve a rechazar: el contador arranca de cero, así que
    // cuatro rechazos más siguen reintentando sin duplicar el aviso.
    for (let i = 0; i < 4; i += 1) client.fatalRejection();
    assert.equal(client.createdNodes.length, 1, "no se avisa antes de tiempo tras rearmar");
    client.armReconnect();
    assert.equal(client.createdNodes.length, 2, "el quinto rechazo reavisa tras rearmar");
});

test("sse: onopen oculta el banner si la conexión se recupera sola (#214)", () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) client.fatalRejection();
    // En el mundo real pageshow rearma; aquí se fuerza la apertura del source
    // vivo para probar que onopen limpia el aviso y el contador.
    const live = client.state.sources[client.state.sources.length - 1];
    client.armReconnect(); // quinto rechazo => banner
    assert.equal(client.hostNode.children.length, 1);
    live.onopen();
    assert.equal(client.hostNode.children.length, 0, "onopen oculta el banner");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
});

// ---- Issue #236: el banner SSE se sincroniza con el estado real del DOM ----
// El booleano interno pudo desincronizarse del DOM (otro componente movio o
// borro el nodo). Las operaciones de banner reconcilian siempre con los nodos
// reales: nunca duplican, nunca dejan un aviso obsoleto visible y el texto se
// refresca aunque el nodo ya estuviera insertado.

test("sse: un nodo obsoleto con el flag en false se barre al ocultar (#236)", () => {
    const client = mountSseClient();
    assert.equal(client.sandbox.sseStaleBannerShown, false);
    // Otro componente dejo un banner huerfano en el DOM sin que el cliente lo sepa.
    const orphan = client.sandbox.document.createElement("div");
    orphan.id = "sseStaleBanner";
    client.hostNode.append(orphan);
    assert.equal(client.hostNode.children.length, 1);

    client.sandbox.sseHideStaleBanner();
    assert.equal(client.hostNode.children.length, 0, "el nodo huerfano desaparece aunque el flag dijera oculto");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
});

test("sse: show no duplica nodos y refresca el texto del banner vivo (#236)", () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) client.fatalRejection();
    client.armReconnect(); // quinto rechazo => banner visible
    assert.equal(client.hostNode.children.length, 1);

    // Alguien corrompio el texto del banner (quedo obsoleto).
    const shown = client.hostNode.children[0];
    shown.textContent = "texto obsoleto";
    // El flag se desincronizo: dice oculto aunque el nodo siga en el DOM.
    client.sandbox.sseStaleBannerShown = false;

    client.sandbox.sseShowStaleBanner();
    assert.equal(client.hostNode.children.length, 1, "no se inserta un segundo banner");
    assert.equal(client.createdNodes.length, 1, "no se creo ningun nodo nuevo");
    assert.match(shown.textContent, /Reabre el panel/, "el texto del banner vivo se refresca");
    assert.equal(client.sandbox.sseStaleBannerShown, true, "el flag se reconcilia con el DOM");
});

test("sse: si el nodo fue retirado del DOM, show lo vuelve a insertar (#236)", () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) client.fatalRejection();
    client.armReconnect(); // banner visible, flag en true
    assert.equal(client.hostNode.children.length, 1);

    // Otro componente vacio el contenedor del banner sin avisar al cliente.
    client.hostNode.replaceChildren();
    client.sandbox.sseShowStaleBanner();
    assert.equal(client.hostNode.children.length, 1, "el aviso se restablece porque el DOM dice que no esta");
    assert.equal(client.createdNodes.length, 2, "el nodo desconectado no cuenta: se fabrica un banner nuevo");
});

test("sse: hide barre tambien los banners duplicados (#236)", () => {
    const client = mountSseClient();
    client.sandbox.sseShowStaleBanner();
    const first = client.hostNode.children[0];
    assert.ok(first, "show inserta el banner");
    // Duplicado historico con el marcador, pero sin el id (otro script se lo cambio).
    const dup = client.sandbox.document.createElement("div");
    dup.setAttribute("data-sse-stale-banner", "");
    client.hostNode.append(dup);
    assert.equal(client.hostNode.children.length, 2);

    client.sandbox.sseHideStaleBanner();
    assert.equal(client.hostNode.children.length, 0, "ni el banner ni el duplicado sobreviven a hide");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
});

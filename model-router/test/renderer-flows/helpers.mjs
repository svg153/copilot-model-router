// Issue #376: harness compartido extraído de renderer-flows.test.mjs.
// node --test solo detecta *.test.mjs, así que este fichero no se ejecuta
// como test: provee el servidor loopback por fichero (setupLoopbackServer)
// y los helpers de mounting en `vm` que usaban los tests del monolito.
// La semántica de los tests es idéntica; solo cambian los bindings de módulo
// (entry/routing se resuelven vía ctx devuelto por setupLoopbackServer).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { closeServer, removeTempDir } from "../suite-helpers.mjs";
// Issue #500: imported through the domain barrels instead of individual
// client-*.mjs modules (same constants, smaller import graph).
import { CLIENT_ROUTERS, CLIENT_ACTIONS } from "../../renderer/routing-view.mjs";
import { CLIENT_CORE } from "../../renderer/catalog-view.mjs";
// Issue #920: chunk bajo demanda del «Historial» (antes dentro del entry eager).
import { CLIENT_HISTORY } from "../../renderer/client-history.mjs";

export const stubCatalog = {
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

// Flag mutable: cuando es true el servidor degrada el post-persist del apply
// (200 con warning en vez de 500) — mismo mecanismo que #120.
export const flags = { subagentSettingsFail: false };

let ctx = null;

// Arranca el servidor loopback con un COPILOT_HOME aislado (puerto efímero,
// server.listen(0)), igual que el before() del monolito.
export async function setupLoopbackServer() {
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

    const { startServer } = await import("../../server.mjs");
    const routing = await import("../../routing.mjs");
    const entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        // notifyAfterPersist solo degrada cuando el paso LANZA: devolver false
        // deja applied=false pero sin warning (#120/#142).
        applySubagentSettings: async () => {
            if (flags.subagentSettingsFail) throw new Error("settings apply failed (test)");
            return true;
        },
    });

    ctx = { entry, home, base: () => entry.url, routing };
    return ctx;
}

export async function teardownLoopbackServer() {
    await closeServer(ctx.entry);
    await removeTempDir(ctx.home);
    ctx = null;
}

// (línea 115 del original: const base = () => entry.url;)
export const base = () => ctx.entry.url;

/**
 * Siembra un router escribiendo el fichero directamente (sin pasar por
 * saveRouter) para NO crear snapshots de undo: el primer test necesita un
 * estado de routers sin versión previa que deshacer.
 */
export async function seedRouter(doc) {
    await mkdir(ctx.routing.ROUTERS_DIR, { recursive: true });
    await writeFile(join(ctx.routing.ROUTERS_DIR, `${doc.name}.json`), JSON.stringify(doc, null, 2));
}

export const serverSnapshot = async () => {
    const payload = await (await fetch(`${base()}routers`)).json();
    return { names: payload.routers.map((r) => r.name), revision: payload.revision, undos: payload.undos };
};

// Los objetos que produce el código del cliente viven en el contexto `vm` y
// traen sus propios prototipos: deepStrictEqual los rechaza aunque la forma
// coincida. Round-trip por JSON para comparar formas, no proveniencias.
export const plain = (value) => JSON.parse(JSON.stringify(value));

function makeNode(tag) {
    const _classes = new Set();
    return {
        tag,
        children: [],
        style: {},
        dataset: {},
        attrs: {},
        parentNode: null,
        // Issue #464: classList shim for the toy DOM so code can toggle
        // visibility classes instead of inline style.display.
        classList: {
            add(...names)     { names.forEach((n) => _classes.add(n)); },
            remove(...names)  { names.forEach((n) => _classes.delete(n)); },
            contains(name)    { return _classes.has(name); },
            toggle(name)      { if (_classes.has(name)) { _classes.delete(name); return false; } _classes.add(name); return true; },
            get value()       { return [..._classes].join(" "); },
        },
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

export function walkButtons(node, out = []) {
    for (const child of node.children || []) {
        if (child.tag === "button") out.push(child);
        walkButtons(child, out);
    }
    return out;
}

const noop = function () {};

/**
 * Monta la sección de routers del canvas sobre el servidor real. Devuelve el
 * estado global del cliente, los POST emitidos y los modales abiertos.
 */
export function mountRoutersClient({ routers = [], routersRevision = "absent", routersUndos = 0, state, dirty = false }) {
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
        // Issue #820: fetchWithTimeout vive en client-core; el harness de routers
        // (que solo monta CLIENT_ROUTERS) siembra el envoltorio sin timeout: los
        // flujos contra el servidor real responden rápido y el timeout se ejercita
        // en renderer-fetch-timeout.test.mjs.
        fetchWithTimeout: (path, options) => fetchImpl(path, options),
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
        // Issue #750: el mapa code→texto vive en client-actions; en el harness
        // bastamos con devolver el código para assertar el reporte por ítem.
        errorCodeDetail: (code) => String(code || ""),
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
            headers: { "Content-Type": "application/json", "X-Router-Token": ctx.entry.token },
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
        get modals() { return modals; },
        setDraft(draft) { sandbox.routerEditorDraft = draft; },
        renderRouters: () => sandbox.renderRouters(),
        applyBroadcast: (data) => sandbox.applyBroadcastRoutersUndos(data),
        doSaveRouter: (originalName) => sandbox.doSaveRouter(originalName),
        doUndoRouters: () => sandbox.doUndoRouters(),
        doDeleteRouter: (name) => sandbox.doDeleteRouter(name),
        doApplyRouter: (name) => sandbox.doApplyRouter(name),
        moveRouter: (index, delta) => sandbox.moveRouter(index, delta),
        // Issue #750: selección y acciones en lote para los renderer-flows.
        get bulkSelection() { return sandbox.bulkSelection; },
        selectedRouterNames: () => sandbox.selectedRouterNames(),
        setBulkSelection: (name, checked) => sandbox.setBulkSelection(name, checked),
        setBulkSelectionAll: (checked) => sandbox.setBulkSelectionAll(checked),
        loadBulkExport: (names) => sandbox.loadBulkExport(names),
        confirmImportBulkProfile: (profile) => sandbox.confirmImportBulkProfile(profile),
        applyImportBulkProfile: (profile) => sandbox.applyImportBulkProfile(profile),
    };
}

/**
 * Issue #994: monta CLIENT_ROUTERS sobre un DOM de juguete que captura eventos
 * (sin servidor): el buscador y el filtro de proveedor con un timer falso, para
 * asertar el debounce y el filtrado sin tocar la pila de undo del servidor.
 * `clear()` devuelve el nodo real (como el clear de core-dom.mjs) para que
 * renderRouters pinte las tarjetas filtradas en el árbol.
 */
export function mountRoutersFilterClient({ routers = [] } = {}) {
    const nodes = new Map();
    const timers = [];

    function getNode(id) {
        if (!nodes.has(id)) {
            const node = makeNode("div");
            const listeners = {};
            node.listeners = listeners;
            node.addEventListener = (type, fn) => { (listeners[type] ||= []).push(fn); };
            nodes.set(id, node);
        }
        return nodes.get(id);
    }

    const sandbox = {
        console,
        document: {
            getElementById: (id) => getNode(id),
            createElement: (tag) => elShim(tag),
        },
        clear: (id) => {
            const node = getNode(id);
            node.replaceChildren();
            return node;
        },
        el: elShim,
        renderAll: () => {},
        L: (es) => es,
        UI_LANG: "es",
        effortLevels: ["low", "high"],
        modelPolicies: ["required", "preferred"],
        state: { version: 1, roles: {}, subagents: { agents: {} } },
        routers,
        routersRevision: "absent",
        routersUndos: 0,
        // Timer falso: el debounce (~120 ms) no depende del reloj real y el
        // test decide cuándo dispara (flushTimers).
        setTimeout: (fn, ms) => {
            const timer = { fn, ms, fired: false, cancelled: false };
            timers.push(timer);
            return timers.length;
        },
        clearTimeout: (id) => {
            const timer = timers[id - 1];
            if (timer) timer.cancelled = true;
        },
    };

    createContext(sandbox);
    runInContext(CLIENT_ROUTERS, sandbox);
    sandbox.wireRoutersTab();

    return {
        sandbox,
        node: (id) => getNode(id),
        render: () => sandbox.renderRouters(),
        /** Dispara input/change sobre el nodo con el valor dado. */
        fire: (id, type, value) => {
            const node = getNode(id);
            node.value = value;
            for (const fn of node.listeners[type] || []) fn({ target: node });
        },
        /** Dispara los timers de debounce pendientes (un render por tanda). */
        flushTimers: () => {
            const pending = timers.filter((t) => !t.fired && !t.cancelled);
            for (const t of timers) t.fired = true;
            pending.forEach((t) => t.fn());
            return pending.length;
        },
        get pendingTimers() { return timers.filter((t) => !t.fired && !t.cancelled).length; },
        /** Nombre (displayName || name) de las tarjetas listitem pintadas. */
        cardNames: () => (nodes.get("routersList").children || [])
            .filter((child) => child.attrs.role === "listitem")
            .map((card) => card.children.find((child) => child.tag === "strong").textContent),
        /** Valores del select de proveedor («all» + presentes, ordenados). */
        providerOptions: () => (nodes.get("routersProviderFilter").children || []).map((option) => option.value),
        get filters() { return { ...sandbox.routersFilters }; },
    };
}

/**
 * Monta el core del canvas (CORE + ACTIONS concatenados, como en el HTML real)
 * sobre el servidor loopback. Devuelve el sandbox, el registro de peticiones
 * y getters de conveniencia para las aserciones.
 */
export function mountCoreClient(boot, { uiLang = "es", withRouters = false } = {}) {
    const requests = [];
    const coreTimers = [];
    const nodes = new Map();
    const body = makeNode("body");
    const htmlAttrs = {};
    const storage = {};

    async function fetchImpl(path, init) {
        // Issue #467: estos tests corren SIN stream SSE en vivo (antes el
        // sandbox no tenia EventSource y open() salia por el catch). El
        // fetch real del cliente conectaria al servidor y los broadcasts de
        // guardado dispararian renderAll, alterando los conteos de renders.
        // Se responde 403: el cliente arma su backoff (timer inerte) y nada mas.
        if (String(path).includes("/events")) {
            return { ok: false, status: 403, body: null };
        }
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
        // Issue #467: el cliente SSE es fetch + ReadableStream; necesita estos
        // globals. El timer de reconexión se registra pero no se dispara: estos
        // tests no ejercitan el backoff (sse-connection-limit sí, con su propio
        // sandbox de spies).
        AbortController,
        TextDecoder,
        setTimeout: (fn, ms) => { coreTimers.push({ fn, ms }); return coreTimers.length; },
        clearTimeout: () => {},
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
        renderFailoverTrail: noop,
        renderRouterHealth: noop,
        renderRouterHistory: noop,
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
        renderPlaygroundRouters: noop,
    };
    createContext(sandbox);
    runInContext(CLIENT_CORE + "\n" + CLIENT_ACTIONS, sandbox);
    // Issue #915: los flujos del «Historial» necesitan las funciones reales de
    // CLIENT_ROUTERS (rememberRoutersUndos/adoptRoutersConflict) que el doRestore
    // invoca tras un restore exitoso o un 412. Se montan después de CORE+ACTIONS
    // (como en la página real, todo concatenado) y pisan los stubs noop.
    if (withRouters) runInContext(CLIENT_ROUTERS, sandbox);
    // Issue #920: el panel «Historial» vive ahora en un chunk bajo demanda
    // (/panels/history.js); en el sandbox se simula el estado «chunk cargado»
    // montando CLIENT_HISTORY tras el resto, para que loadRouterHistory /
    // restoreHistorySnapshot / doRestoreHistory existan como en la página
    // después de activar la pestaña Routers.
    runInContext(CLIENT_HISTORY, sandbox);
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
export async function bootCore() {
    const payload = await (await fetch(`${base()}routing`)).json();
    return {
        routing: payload.routing,
        catalog: stubCatalog,
        catalogDiagnostics: {},
        benchmarks: { rows: [], meta: {}, source: "none" },
        effortLevels: ["low", "medium", "high"],
        subagentTypes: ["explore", "task"],
        modelPolicies: ["required", "preferred"],
        routerToken: ctx.entry.token,
        routingRevision: payload.revision,
        routers: [],
        routersRevision: "absent",
    };
}

export const routingFromDisk = async () => (await (await fetch(`${base()}routing`)).json()).routing;
export const revisionFromDisk = async () => (await (await fetch(`${base()}routing`)).json()).revision;

// Los onclick de los modales lanzan handlers async sin promesa visible:
// se sondea la condición con timeout corto.
export async function until(condition, message) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (await condition()) return;
        await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    throw new Error(message || "la condición nunca llegó a ser verdadera");
}

// --- Issue #194/#467: el timer de reconexión SSE se cancela al cerrar la página --
// El backoff de #177 deja un setTimeout pendiente que sobrevivía al cierre del
// panel. Se corta el bloque SSE real del string embebido en CLIENT_ACTIONS (no
// es una copia) y se ejecuta en un `vm` con spies de timers, un mock de
// fetch() (Issue #467: EventSource fue reemplazado por fetch + ReadableStream)
// y window.addEventListener: así se comprueba que pagehide/unload cancelan el
// temporizador y abortan la apertura viva, que la operación es idempotente y
// que un rechazo tardío ya no rearma nada.
const SSE_BLOCK_START = CLIENT_ACTIONS.indexOf("// Issue #177");
assert.ok(SSE_BLOCK_START >= 0, "el bloque SSE de #177 debe estar en CLIENT_ACTIONS");
export const SSE_CLIENT_CODE = CLIENT_ACTIONS.slice(SSE_BLOCK_START);

// La cadena de promesas del cliente (fetch.then / reader.read.then) corre en
// microtasks: los tests hacen await flush() antes de afirmar.
const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });

export function mountSseClient() {
    const state = { sources: [], scheduled: [], cleared: [], listeners: {} };
    // Issue #214: receptáculo del banner y nodos creados por el cliente.
    const hostNode = makeNode("div");
    const createdNodes = [];
    // Issue #467: una "fuente" es una llamada de fetch. accept/refuse/
    // networkError resuelven la promesa que el cliente consume; pushFrame/
    // end/failStream alimentan el ReadableStream del body una vez aceptada.
    function fetchStub(url, init) {
        const src = {
            url,
            headers: (init && init.headers) || {},
            signal: init ? init.signal : undefined,
            settled: false,
        };
        src.promise = new Promise((resolve, reject) => {
            src._resolve = (value) => { src.settled = true; resolve(value); };
            src._reject = (error) => { src.settled = true; reject(error); };
        });
        src.accept = (status = 200) => src._resolve({
            ok: status >= 200 && status < 300,
            status,
            body: new ReadableStream({ start: (controller) => { src.streamController = controller; } }),
        });
        src.refuse = (status = 503) => src._resolve({ ok: false, status, body: null });
        src.networkError = (message = "network down") => src._reject(new Error(message));
        src.pushFrame = (text) => src.streamController.enqueue(new TextEncoder().encode(text));
        src.end = () => src.streamController.close();
        src.failStream = (error = new Error("stream blew up")) => src.streamController.error(error);
        state.sources.push(src);
        return src.promise;
    }
    const sandbox = {
        fetch: fetchStub,
        AbortController,
        TextDecoder,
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
        // Issue #467: ROUTER_TOKEN alimenta el header Authorization, no la URL.
        ROUTER_TOKEN: "test-token",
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
    // Simula el rechazo fatal del servidor (#177/#467): la promesa de fetch
    // resuelve con un status no-200, el cliente descarta la respuesta y arma el
    // timer de backoff. Se deja pendiente: así se puede cerrar la página con el
    // temporizador en el aire, que es justo el leak de #194.
    const armReconnect = async () => {
        const source = state.sources[state.sources.length - 1];
        source.refuse(503);
        await flush();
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
    const fatalRejection = async () => {
        const source = await armReconnect();
        drainReconnect();
        return source;
    };
    return { sandbox, state, flush, pending, fire, armReconnect, drainReconnect, fatalRejection, hostNode, createdNodes };
}

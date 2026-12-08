// Issue #790: Ctrl/Cmd+Enter must trigger the SAME apply flow as the per-card
// «Aplicar router» button — the #772/#780 dry-run preview modal — and never
// write to the server without the user's confirmation. The sliced #771
// keyboard block (client-actions.mjs) runs in the same node:vm sandbox as the
// real CLIENT_ROUTERS fragment against a loopback server, so the shortcut
// drives the actual doApplyRouter → fetchApplyPreview → confirmApplyPreview
// chain: pressing the shortcut opens the preview modal and emits no
// /routers/apply POST; only clicking «Aplicar router» inside the modal writes.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createContext, runInContext } from "node:vm";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-790-"));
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
const { CLIENT_ROUTERS } = await import("../renderer/routing-view.mjs");
const { CLIENT_ACTIONS } = await import("../renderer/client-actions.mjs");

const BLOCK_START = CLIENT_ACTIONS.indexOf("// Issue #771: global keyboard shortcuts — begin #771 block");
const BLOCK_END = CLIENT_ACTIONS.indexOf("// Issue #771: end #771 block");

const stubCatalog = {
    providers: [
        {
            name: "custom",
            models: [
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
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
    switching: "manual",
    routes: [
        { name: "cheap-docs", models: ["custom/flash"], effort: "low" },
    ],
};

let entry;

before(async () => {
    await rm(routing.ROUTERS_DIR, { recursive: true, force: true });
    await routing.saveRouter(FAST_LANE);
    entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;

// DOM mínimo: cada nodo registra sus hijos y copia las props (incl. onclick)
// para poder localizar los botones del modal de confirmación.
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
        focus() { this.focused = true; },
        querySelector() { return null; },
    };
}

function elShim(tag, props) {
    const node = makeNode(tag);
    if (props) Object.assign(node, props);
    return node;
}

function walk(node, out) {
    out.push(node);
    for (const child of node.children) walk(child, out);
    return out;
}

/**
 * Monta el cliente de routers REAL + el bloque de atajos #771/#790 en un único
 * sandbox `vm` contra el servidor loopback. Devuelve el keydown capturado, los
 * POST emitidos y los modales de preview abiertos.
 */
function mountClient({ routers = [], activeRouter = null } = {}) {
    assert.ok(BLOCK_START >= 0, "the #771 shortcut block must be present in CLIENT_ACTIONS");
    assert.ok(BLOCK_END > BLOCK_START, "the #771 shortcut block must be terminated");
    const shortcutSource = CLIENT_ACTIONS.slice(BLOCK_START, BLOCK_END);

    const posts = [];
    const modals = [];
    const previews = [];
    let openModals = 0;
    const statusNode = { textContent: "", dataset: {} };
    const listeners = {};

    async function fetchImpl(path, init) {
        // Issue #799: contar cada fetch de preview para demostrar que un
        // segundo disparo en vuelo no emite un segundo apply-preview.
        if (typeof path === "string" && path.indexOf("/routers/apply-preview") === 0) previews.push(path);
        return fetch(new URL(path, base()), init);
    }

    const sandbox = {
        fetch: fetchImpl,
        // Issue #820: envoltorio sin timeout (el timeout real se ejercita en renderer-fetch-timeout.test.mjs).
        fetchWithTimeout: (path, options) => fetchImpl(path, options),
        console,
        document: {
            addEventListener(type, fn) { listeners[type] = fn; },
            getElementById: (id) => (id === "routersStatus" ? statusNode : { focused: false, focus() { this.focused = true; } }),
            querySelector: (selector) => {
                assert.equal(selector, ".fb-backdrop", "the modal guard only probes .fb-backdrop");
                return openModals > 0 ? { className: "fb-backdrop" } : null;
            },
            querySelectorAll: (selector) => {
                assert.equal(selector, "#tabs button", "the tab branch only reads the tab bar");
                return [];
            },
        },
        clear: () => null,
        el: elShim,
        renderAll: () => {},
        L: (es) => es,
        friendlyError: (error) => String(error?.message ?? error),
        UI_LANG: "es",
        effortLevels: ["low", "high"],
        modelPolicies: ["required", "preferred"],
        state: {
            version: 1,
            roles: { plan: { model: "custom/plan" } },
            subagents: { agents: {} },
            ...(activeRouter ? { activeRouter } : {}),
        },
        savedRouting: { version: 1, roles: { plan: { model: "custom/plan" } }, subagents: { agents: {} } },
        dirty: false,
        routers,
        routersRevision: "absent",
        routingRevision: "absent",
        // modalChrome vive en client-actions; el stub captura cada modal y
        // marca/desmarca el backdrop para que shortcutModalOpen vea el estado.
        modalChrome: () => {
            const modal = makeNode("div");
            modals.push(modal);
            openModals += 1;
            return { modal, detach() { modal.dataset.detached = "1"; openModals -= 1; } };
        },
        // Los demás colaboradores del bloque #771 que el atajo #790 no toca.
        activateTab: () => {},
        applyRouting: () => { throw new Error("applyRouting must not run from the shortcut"); },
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
    runInContext(shortcutSource, sandbox);
    assert.equal(typeof listeners.keydown, "function", "the block registers a document keydown listener");

    function press(props) {
        let prevented = false;
        const event = {
            key: "", code: "", ctrlKey: false, metaKey: false, altKey: false,
            target: null, defaultPrevented: false,
            preventDefault: () => { prevented = true; },
            ...props,
        };
        listeners.keydown(event);
        return prevented;
    }

    const findButton = (className) => {
        for (const modal of modals) {
            const hit = walk(modal, []).find((n) => n.tag === "button" && n.className === className);
            if (hit) return hit;
        }
        return null;
    };

    // doApplyRouter es async (fetch del preview); el handler del keydown no se
    // awaiting, así que el test drena los turns hasta que el modal aparezca.
    async function settle(predicate) {
        for (let i = 0; i < 50; i += 1) {
            if (predicate()) return;
            await new Promise((resolve) => { setTimeout(resolve, 10); });
        }
        throw new Error("condition never settled");
    }

    return {
        sandbox,
        posts,
        previews,
        statusNode,
        modals,
        press,
        modalCount: () => modals.length,
        confirmButton: () => findButton("danger"),
        settle,
    };
}

test("Ctrl+Enter abre el preview del router activo y NO aplica hasta confirmar", async () => {
    const client = mountClient({
        routers: [FAST_LANE],
        activeRouter: { name: "fast-lane", switching: "manual", routes: FAST_LANE.routes },
    });

    assert.equal(client.press({ key: "Enter", ctrlKey: true }), true, "el atajo previene el default del navegador");
    await client.settle(() => client.modalCount() === 1);

    assert.equal(client.modalCount(), 1, "se abre el modal de preview (#780)");
    assert.equal(
        client.posts.filter((call) => call.path === "/routers/apply").length,
        0,
        "ningún POST /routers/apply sin confirmación del usuario"
    );
    assert.ok(client.confirmButton(), "el modal tiene el botón «Aplicar router»");

    // Con el modal abierto el atajo se ignora: no se apila un segundo preview.
    assert.equal(client.press({ key: "Enter", ctrlKey: true }), false);
    assert.equal(client.modalCount(), 1, "un modal abierto bloquea el atajo");
    assert.equal(client.posts.filter((call) => call.path === "/routers/apply").length, 0);

    // La confirmación explícita sí escribe.
    await client.confirmButton().onclick();
    assert.ok(
        client.posts.some((call) => call.path === "/routers/apply"),
        "al confirmar el modal se ejecuta el apply real"
    );
});

test("Cmd+Enter es la variante macOS del mismo flujo", async () => {
    const client = mountClient({ routers: [FAST_LANE] });

    assert.equal(client.press({ key: "Enter", metaKey: true }), true);
    await client.settle(() => client.modalCount() === 1);
    assert.equal(client.modalCount(), 1);
    assert.equal(client.posts.filter((call) => call.path === "/routers/apply").length, 0);
    await client.confirmButton().onclick();
    assert.ok(client.posts.some((call) => call.path === "/routers/apply"));
});

test("Ctrl+Enter cae al primer router de la lista cuando no hay router activo", async () => {
    const client = mountClient({ routers: [FAST_LANE] });

    client.press({ key: "Enter", ctrlKey: true });
    await client.settle(() => client.modalCount() === 1);
    assert.equal(client.modalCount(), 1, "sin activeRouter se usa routers[0]");
    assert.equal(client.posts.filter((call) => call.path === "/routers/apply").length, 0);
});

test("Ctrl+Enter sin routers solo informa el registro vacío (sin modal ni POST)", () => {
    const client = mountClient({ routers: [] });

    assert.equal(client.press({ key: "Enter", ctrlKey: true }), true);
    assert.equal(client.modalCount(), 0, "no hay nada que previsualizar");
    assert.equal(client.posts.length, 0);
    assert.match(client.statusNode.textContent, /No hay routers que aplicar/);
});

test("Ctrl+Enter dentro de un input se ignora (el atajo no roba la tecla)", () => {
    const client = mountClient({ routers: [FAST_LANE] });

    assert.equal(client.press({ key: "Enter", ctrlKey: true, target: { tagName: "INPUT" } }), false);
    assert.equal(client.modalCount(), 0);
    assert.equal(client.posts.length, 0);
});

// Issue #799: entre la pulsación y la apertura del modal hay un
// await fetchApplyPreview. Una segunda pulsación (Ctrl+Enter o el botón por
// tarjeta, que comparten doApplyRouter) llegaba con el modal aún cerrado,
// shortcutModalOpen no bloqueaba y se apilaban dos previews/modales.
test("Issue #799: un segundo disparo con el preview en vuelo no emite un segundo apply", async () => {
    const client = mountClient({
        routers: [FAST_LANE],
        activeRouter: { name: "fast-lane", switching: "manual", routes: FAST_LANE.routes },
    });

    // Doble disparo sin drena: la segunda pulsación llega mientras el primer
    // fetchApplyPreview sigue en vuelo (el modal aún no existe).
    assert.equal(client.press({ key: "Enter", ctrlKey: true }), true);
    client.sandbox.doApplyRouter("fast-lane"); // mismo camino que el botón por tarjeta
    await client.settle(() => client.modalCount() === 1);
    // Margen para que cualquier fetch espurio tendría tiempo de resolverse.
    await new Promise((resolve) => { setTimeout(resolve, 200); });

    assert.equal(client.previews.length, 1, "un solo fetch de apply-preview pese al doble disparo");
    assert.equal(client.modalCount(), 1, "un solo modal de preview (sin apilado)");
    assert.equal(
        client.posts.filter((call) => call.path === "/routers/apply").length,
        0,
        "ningún POST /routers/apply sin confirmación"
    );

    // Tras cancelar, el flag queda limpio y un nuevo disparo vuelve a funcionar.
    const cancel = walk(client.modals[0], []).find((n) => n.tag === "button" && n.textContent === "Cancelar");
    assert.ok(cancel, "el modal tiene botón Cancelar");
    cancel.onclick();
    await client.press({ key: "Enter", ctrlKey: true });
    await client.settle(() => client.modalCount() === 2);
    assert.equal(client.previews.length, 2, "tras cancelar se puede volver a previsualizar");
});

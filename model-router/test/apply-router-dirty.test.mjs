// Regresión issue #119: "Aplicar router" sustituía el routing en memoria por el
// del servidor sin consultar `dirty`. Los cambios locales sin guardar se
// descartaban en silencio y la pestaña quedaba marcada como sucia sobre el estado
// del servidor, así que el modal de revisión listaba como pendientes los cambios
// que el propio apply acababa de aplicar.
//
// El cliente es una cadena que se inyecta en el HTML, así que aquí se ejecuta la
// sección CLIENT_ROUTERS dentro de un contexto `vm` contra el servidor loopback
// real (mismo aislamiento que routers-revision-refresh.test.mjs) y con un DOM
// mínimo que registra los `onclick` de los botones del modal de confirmación.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createContext, runInContext } from "node:vm";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-119-"));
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
// Issue #500: imported through the routing barrel.
const { CLIENT_ROUTERS } = await import("../renderer/routing-view.mjs");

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

// DOM mínimo: cada nodo registra sus hijos y copia las props (incl. onclick) para
// poder localizar el botón «Aplicar y descartar» y disparar su handler.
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

function walk(node, out) {
    out.push(node);
    for (const child of node.children) walk(child, out);
    return out;
}

/**
 * Monta la sección de routers del canvas sobre el servidor real.
 * Devuelve el estado global del cliente, los POST emitidos y los modales que se
 * abrieron (para poder pulsar sus botones).
 */
function mountRoutersClient({ dirty = false, routers = [], routersRevision = "absent", routingRevision = "absent" }) {
    const posts = [];
    const modals = [];
    const statusNode = { textContent: "", dataset: {} };

    async function fetchImpl(path, init) {
        return fetch(new URL(path, base()), init);
    }

    const sandbox = {
        fetch: fetchImpl,
        // Issue #820: envoltorio sin timeout (el timeout real se ejercita en renderer-fetch-timeout.test.mjs).
        fetchWithTimeout: (path, options) => fetchImpl(path, options),
        console,
        document: { getElementById: (id) => (id === "routersStatus" ? statusNode : null) },
        clear: () => null,
        el: elShim,
        renderAll: () => {},
        L: (es) => es,
        friendlyError: (error) => String(error?.message ?? error),
        UI_LANG: "es",
        effortLevels: ["low", "high"],
        modelPolicies: ["required", "preferred"],
        // Estado inicial: una edición local distinta de lo que devolverá el apply.
        state: { version: 1, roles: { plan: { model: "custom/local-edit" } }, subagents: { agents: {} } },
        savedRouting: { version: 1, roles: { plan: { model: "custom/plan" } }, subagents: { agents: {} } },
        dirty,
        routers,
        routersRevision,
        routingRevision,
        // modalChrome vive en client-actions; se sustituye por un stub que captura
        // el modal para poder pulsar el botón de confirmar.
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

    const findButton = (className) => {
        for (const modal of modals) {
            const hit = walk(modal, []).find((n) => n.tag === "button" && n.className === className);
            if (hit) return hit;
        }
        return null;
    };

    return {
        sandbox,
        posts,
        get dirty() { return sandbox.dirty; },
        get state() { return sandbox.state; },
        get savedRouting() { return sandbox.savedRouting; },
        get modalCount() { return modals.length; },
        confirmButton: () => findButton("danger"),
        cancelButton: () => walk(modals[0] || makeNode("div"), []).find((n) => n.tag === "button" && !n.className),
        doApplyRouter: (name) => sandbox.doApplyRouter(name),
    };
}

test("aplicar con cambios sin guardar pide confirmación y NO escribe hasta confirmarlo", async () => {
    const client = mountRoutersClient({ dirty: true, routers: [FAST_LANE] });

    await client.doApplyRouter("fast-lane");

    assert.equal(client.modalCount, 1, "debe abrirse el modal de confirmación");
    assert.equal(
        client.posts.filter((call) => call.path === "/routers/apply").length,
        0,
        "no se puede aplicar mientras no se confirme"
    );
    assert.equal(client.dirty, true, "la pestaña sigue sucia hasta confirmar");
    assert.ok(client.confirmButton(), "el modal debe tener el botón de confirmar");
});

test("al confirmar un apply con cambios sucios el estado queda limpio y savedRouting refleja el router", async () => {
    const client = mountRoutersClient({ dirty: true, routers: [FAST_LANE] });

    await client.doApplyRouter("fast-lane");
    const confirm = client.confirmButton();
    assert.ok(confirm, "debe existir el botón «Aplicar router» del preview");
    await confirm.onclick();

    // El apply realmente ocurrió.
    assert.ok(client.posts.some((call) => call.path === "/routers/apply"), "confirmado, se llama a /routers/apply");

    // Núcleo del issue #119: tras aplicar, la pestaña deja de estar sucia y el
    // punto de comparación del diff es el routing que el servidor acaba de escribir.
    assert.equal(client.dirty, false, "el apply correcto limpia el flag de cambios sin guardar");
    assert.deepEqual(
        client.savedRouting,
        client.state,
        "savedRouting debe coincidir con el router aplicado (ni un pendiente fantasma en el diff)"
    );
    // Y el estado ya no es la edición local previa: es el routing del servidor
    // (la edición local "custom/local-edit" se descartó al confirmar).
    assert.notEqual(client.state.roles.plan.model, "custom/local-edit");
});

test("aplicar sin cambios sucios también muestra el preview (#772) y aplica al confirmarlo", async () => {
    // Issue #772: el dry-run ya no depende de `dirty` — todo apply pasa por el
    // modal de preview antes de escribir; sin cambios sucios el modal solo lleva
    // el diff (sin el aviso de descarte), pero sigue siendo obligatorio.
    const client = mountRoutersClient({ dirty: false, routers: [FAST_LANE] });

    await client.doApplyRouter("fast-lane");

    assert.equal(client.modalCount, 1, "el preview se muestra siempre, también sin dirty");
    assert.equal(
        client.posts.filter((call) => call.path === "/routers/apply").length,
        0,
        "el preview por sí solo no escribe nada"
    );
    assert.ok(client.confirmButton(), "el modal debe tener el botón de confirmar");

    await client.confirmButton().onclick();
    assert.ok(client.posts.some((call) => call.path === "/routers/apply"), "al confirmar se aplica de una vez");
    assert.equal(client.dirty, false);
    assert.deepEqual(client.savedRouting, client.state);
});

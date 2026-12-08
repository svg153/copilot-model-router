// Regresión issue #102: /routers/apply responde con la revisión de routing.json.
// Si esa revisión se guarda en `routersRevision`, el siguiente /routers/save (o
// /routers/delete) manda un `baseRevision` ajeno y el servidor responde 412 sin
// conflicto real. El refresco silencioso (`catch` vacío) lo corregía por
// accidente, pero si fallaba el aviso no existía.
//
// El cliente es una cadena que se inyecta en el HTML, así que aquí se ejecuta
// la sección CLIENT_ROUTERS dentro de un contexto `vm` con un `fetch` apuntando
// al servidor loopback real (mismo aislamiento de COPILOT_HOME que
// routing-routers.test.mjs) para poder observar qué envía de verdad.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createContext, runInContext } from "node:vm";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-102-"));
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

let entry;

before(async () => {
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

// DOM mínimo con hijos rastreables (issue #772): el apply ahora pasa por un
// modal de preview, así que el harness necesita localizar y pulsar su botón de
// confirmar, igual que en apply-router-dirty.test.mjs.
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
 * `refreshMode`: "ok" | "throw" | "dud" (respuesta sin revisión fiable).
 * Devuelve el estado global del cliente y las peticiones POST que emitió.
 */
function mountRoutersClient({ refreshMode = "ok", routers = [], routersRevision = "absent", routingRevision = "absent" }) {
    const posts = [];
    const modals = [];
    const statusNode = { textContent: "", dataset: {} };

    async function fetchImpl(path, init) {
        if (path === "/routers" && (!init || init.method === undefined)) {
            if (refreshMode === "throw") throw new TypeError("failed to fetch");
            if (refreshMode === "dud") {
                return { json: async () => ({ routers: [] }) };
            }
        }
        return fetch(new URL(path, base()), init);
    }

    const sandbox = {
        fetch: fetchImpl,
        // Issue #820: envoltorio sin timeout (el timeout real se ejercita en renderer-fetch-timeout.test.mjs).
        fetchWithTimeout: (path, options) => fetchImpl(path, options),
        console,
        document: { getElementById: (id) => (id === "routersStatus" ? statusNode : null) },
        // El resto del canvas: `clear` sin nodo hace que renderRouters/renderRouterEditor
        // salgan por su guarda temprana; el test solo necesita el DOM del modal de
        // preview (#772) con hijos rastreables.
        clear: () => null,
        el: elShim,
        renderAll: () => {},
        L: (es) => es,
        friendlyError: (error) => String(error?.message ?? error),
        UI_LANG: "es",
        effortLevels: ["low", "high"],
        modelPolicies: ["required", "preferred"],
        state: { version: 1, roles: {} },
        savedRouting: { version: 1, roles: {} },
        dirty: false,
        routers,
        routersRevision,
        routingRevision,
        // modalChrome vive en client-actions; stub que captura el modal de preview.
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
        get status() { return statusNode.textContent; },
        get tone() { return statusNode.dataset.tone ?? ""; },
        get routersRevision() { return sandbox.routersRevision; },
        get routingRevision() { return sandbox.routingRevision; },
        get modalCount() { return modals.length; },
        confirmButton: () => findButton("danger"),
        setDraft(draft) { sandbox.routerEditorDraft = draft; },
        doApplyRouter: (name) => sandbox.doApplyRouter(name),
        doSaveRouter: (originalName) => sandbox.doSaveRouter(originalName),
        refresh: () => sandbox.refreshRoutersFromServer(),
    };
}

const serverRevisions = async () => {
    const routersPayload = await (await fetch(`${base()}routers`)).json();
    const routingPayload = await (await fetch(`${base()}routing`)).json();
    return { routers: routersPayload.revision, routing: routingPayload.revision };
};

test("el apply no contamina routersRevision: el siguiente /routers/save envía el baseRevision válido aunque el refresh falle", async () => {
    await rm(routing.ROUTERS_DIR, { recursive: true, force: true });
    await routing.saveRouter(FAST_LANE);
    const before = await serverRevisions();
    // Un 412 solo es demostrable si ambas revisiones son distintas: si fueran
    // iguales, el bug sería invisible.
    assert.notEqual(before.routers, before.routing);

    const client = mountRoutersClient({
        refreshMode: "throw",
        routers: [FAST_LANE],
        routersRevision: before.routers,
        routingRevision: before.routing,
    });

    await client.doApplyRouter("fast-lane");

    // Issue #772: el apply pasa antes por el modal de preview (dry-run del
    // servidor); nada se escribe hasta pulsar «Aplicar router».
    assert.equal(client.modalCount, 1, "el preview debe abrir su modal");
    assert.equal(
        client.posts.filter((call) => call.path === "/routers/apply").length,
        0,
        "el preview solo lectura no escribe"
    );
    const confirm = client.confirmButton();
    assert.ok(confirm, "el modal de preview debe tener botón de confirmar");
    await confirm.onclick();
    assert.equal(
        client.routersRevision,
        before.routers,
        "routersRevision no debe cambiar cuando el refresh falla (412 espurio en el siguiente save)"
    );
    assert.notEqual(client.routersRevision, before.routing);
    // La revisión que devuelve /routers/apply es la de routing.json: va a su
    // propia variable, no a la de routers.
    const afterApply = await serverRevisions();
    assert.notEqual(afterApply.routing, before.routing, "el apply cambia routing.json; la revisión debe moverse");
    assert.equal(client.routingRevision, afterApply.routing);

    // El fallo del refresh debe verse, no tragarse, y el apply no puede
    // mostrarse como error.
    assert.equal(client.tone, "warn", "el aviso del refresh fallido debe marcarse como warning");
    assert.match(client.status, /aplicado/i);
    assert.match(client.status, /plan→planning/);
    assert.match(client.status, /no se pudo refrescar/i);
    assert.doesNotMatch(client.status, /No se pudo aplicar/i);

    // Y el guardado siguiente tiene que aterrizar: baseRevision correcto y 200.
    client.setDraft({
        name: "segunda-ronda",
        displayName: "",
        description: "",
        switching: "manual",
        routes: [{ name: "cheap", models: "custom/flash", effort: "low", when: "", guidance: "", enforcement: "preferred" }],
    });
    await client.doSaveRouter(null);

    const save = client.posts.find((call) => call.path === "/routers/save");
    assert.ok(save, "el cliente debió llamar /routers/save");
    assert.equal(save.body.baseRevision, before.routers);
    assert.notEqual(save.body.baseRevision, afterApply.routing);
    assert.match(client.status, /guardado/i);
    assert.doesNotMatch(client.status, /Conflicto de revisión/i);

    const onDisk = JSON.parse(await readFile(join(routing.ROUTERS_DIR, "segunda-ronda.json"), "utf8"));
    assert.equal(onDisk.name, "segunda-ronda");
    const afterSave = await serverRevisions();
    assert.notEqual(afterSave.routers, before.routers, "el guardado cambió la revisión de routers");
    // La respuesta de /routers/save es fiable: routersRevision avanza con ella.
    assert.equal(client.routersRevision, afterSave.routers);
});

test("un refresh con respuesta dudosa no reemplaza routersRevision y avisa", async () => {
    const { routers } = await serverRevisions();
    const client = mountRoutersClient({ refreshMode: "dud", routers: [FAST_LANE], routersRevision: routers });

    const warning = await client.refresh();

    assert.match(warning, /no se pudo refrescar/i);
    assert.equal(client.routersRevision, routers, "una revisión dudosa no puede sobrescribir routersRevision");
    assert.equal(client.sandbox.routers.length, 1, "y tampoco vaciar la lista en memoria");
});

test("con el refresh correcto sí se sincronizan routers y routersRevision", async () => {
    const { routers } = await serverRevisions();
    const client = mountRoutersClient({ refreshMode: "ok", routers: [], routersRevision: "absent" });

    const warning = await client.refresh();

    assert.equal(warning, "");
    assert.equal(client.routersRevision, routers);
    assert.ok(client.sandbox.routers.some((router) => router.name === "fast-lane"));
});

// Issue #121: POST /routers/save devuelve {router, revision}; si el refresco
// de la lista falla, esa respuesta canónica debe insertar/actualizar la
// entrada local en vez de dejar la lista desincronizada.
test("save con refresh caído inserta el router devuelto por la respuesta en la lista", async () => {
    await rm(routing.ROUTERS_DIR, { recursive: true, force: true });
    await routing.saveRouter(FAST_LANE);
    const { routers } = await serverRevisions();

    const client = mountRoutersClient({
        refreshMode: "throw",
        routers: [JSON.parse(JSON.stringify(FAST_LANE))],
        routersRevision: routers,
    });
    client.setDraft({
        name: "alfa-nuevo",
        displayName: "Alfa",
        description: "",
        switching: "auto",
        routes: [{ name: "rapid", models: "custom/flash", effort: "low", when: "", guidance: "", enforcement: "preferred" }],
    });
    await client.doSaveRouter(null);

    // El router recién guardado aparece en la lista pese al refresh fallido,
    // insertado en orden alfabético (igual que GET /routers por fichero).
    assert.deepEqual(client.sandbox.routers.map((router) => router.name), ["alfa-nuevo", "fast-lane"]);
    const inserted = client.sandbox.routers[0];
    assert.equal(inserted.displayName, "Alfa");
    assert.equal(inserted.switching, "auto");
    assert.deepEqual(inserted.routes[0].models, ["custom/flash"]);
    // El guardado se muestra como éxito con el aviso de refresco, no como error.
    assert.match(client.status, /guardado/i);
    assert.match(client.status, /no se pudo refrescar/i);
    assert.doesNotMatch(client.status, /No se pudo guardar/i);
    assert.equal(client.tone, "warn");
    // Y la lista local coincide con lo que hay en disco.
    const onDisk = JSON.parse(await readFile(join(routing.ROUTERS_DIR, "alfa-nuevo.json"), "utf8"));
    assert.deepEqual(inserted, onDisk);
});

test("save con refresh dudoso actualiza la entrada editada en lugar de dejar la vieja", async () => {
    await rm(routing.ROUTERS_DIR, { recursive: true, force: true });
    await routing.saveRouter(FAST_LANE);
    const { routers } = await serverRevisions();

    const stale = JSON.parse(JSON.stringify(FAST_LANE));
    stale.displayName = "Nombre obsoleto";
    const client = mountRoutersClient({ refreshMode: "dud", routers: [stale], routersRevision: routers });
    client.setDraft({
        name: "fast-lane",
        displayName: "Fast lane",
        description: "nueva descripción",
        switching: "manual",
        routes: [
            { name: "cheap-docs", models: "custom/flash", effort: "low", when: "documentación", guidance: "", enforcement: "preferred" },
            { name: "planning", models: "custom/think", effort: "", when: "", guidance: "", enforcement: "required" }
        ],
    });
    await client.doSaveRouter("fast-lane");

    // Ni duplicado ni obsoleto: la respuesta del save reemplaza la entrada.
    assert.equal(client.sandbox.routers.length, 1);
    const entry = client.sandbox.routers[0];
    assert.equal(entry.displayName, "Fast lane");
    assert.equal(entry.description, "nueva descripción");
    assert.equal(entry.switching, "manual");
    assert.equal(entry.routes.length, 2);
    assert.equal(entry.routes[1].enforcement, "required");
    // La revisión avanza con la respuesta del save, fiable aunque el refresh falle.
    const afterSave = await serverRevisions();
    assert.equal(client.routersRevision, afterSave.routers);
    assert.match(client.status, /no se pudo refrescar/i);
});

test("save con refresh correcto no duplica: la lista viene del servidor", async () => {
    await rm(routing.ROUTERS_DIR, { recursive: true, force: true });
    await routing.saveRouter(FAST_LANE);
    const { routers } = await serverRevisions();

    const client = mountRoutersClient({
        refreshMode: "ok",
        routers: [JSON.parse(JSON.stringify(FAST_LANE))],
        routersRevision: routers,
    });
    client.setDraft({
        name: "otra-ronda",
        displayName: "",
        description: "",
        switching: "manual",
        routes: [{ name: "base", models: "custom/flash", effort: "", when: "", guidance: "", enforcement: "preferred" }],
    });
    await client.doSaveRouter(null);

    assert.equal(client.sandbox.routers.filter((router) => router.name === "otra-ronda").length, 1);
    assert.equal(client.sandbox.routers.length, 2);
    assert.equal(client.tone, "ok");
    assert.doesNotMatch(client.status, /no se pudo refrescar/i);
});

// Issue #747: preview diff en los modales de importación de router.
//
// El cliente es una cadena que se inyecta en el HTML, así que se ejecuta la
// sección CLIENT_ROUTERS dentro de un contexto `vm` (mismo patrón que
// routers-revision-refresh.test.mjs) con stubs de DOM/fetch. Los tests cubren:
//   1. el cómputo del diff (add/update/keep y cambios de campo),
//   2. el render seguro del preview dentro del modal (solo textContent),
//   3. que el import solo se aplica al confirmar (ningún POST antes).
import assert from "node:assert/strict";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const { CLIENT_ROUTERS } = await import("../renderer/client-routers.mjs");

// Round-trip por JSON: los objetos viven en el contexto `vm` y traen sus
// propios prototipos; deepStrictEqual rechazaría formas idénticas.
const plain = (value) => JSON.parse(JSON.stringify(value));

function makeNode(tag) {
    const node = {
        tag,
        children: [],
        style: {},
        dataset: {},
        attrs: {},
        textContent: undefined,
        append() {
            for (const item of Array.prototype.flat.call(arguments)) {
                if (item) {
                    item.parentNode = node;
                    node.children.push(item);
                }
            }
        },
        replaceChildren() { for (const c of node.children) c.parentNode = null; node.children = []; },
        setAttribute(name, value) { node.attrs[name] = String(value); },
        getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
        addEventListener() {},
        focus() {},
    };
    return node;
}

function elShim(tag, props) {
    const node = makeNode(tag);
    if (props) Object.assign(node, props);
    return node;
}

/** Texto visible de un subárbol (textContent propio + hijos), línea a línea. */
function collectText(node, out = []) {
    if (typeof node.textContent === "string" && node.textContent) out.push(node.textContent);
    for (const child of node.children || []) collectText(child, out);
    return out;
}

function walkButtons(node, out = []) {
    for (const child of node.children || []) {
        if (child.tag === "button") out.push(child);
        walkButtons(child, out);
    }
    return out;
}

const FAST_LANE = {
    version: 1,
    name: "fast-lane",
    displayName: "Fast lane",
    switching: "auto",
    priority: 1,
    routes: [
        { name: "cheap-docs", models: ["custom/flash"], effort: "low", enforcement: "preferred" },
        { name: "planning", models: ["custom/think"], effort: "high" },
    ],
};

const SLOW_LANE = {
    version: 1,
    name: "slow-lane",
    displayName: "Slow lane",
    switching: "manual",
    routes: [{ name: "deep", models: ["custom/think"] }],
};

/**
 * Monta CLIENT_ROUTERS en un sandbox con stubs de DOM y red. `posts` registra
 * cada POST que emite el cliente; el fetch de refresco devuelve una lista
 * vacía fiable para no ensuciar las aserciones.
 */
function mountSandbox({ routers = [] } = {}) {
    const posts = [];
    const modals = [];
    const statusNode = { textContent: "", dataset: {} };
    const sandbox = {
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
        state: { version: 1, roles: {} },
        savedRouting: { version: 1, roles: {} },
        dirty: false,
        routers: JSON.parse(JSON.stringify(routers)),
        routersRevision: "rev-1",
        routingRevision: "rev-1",
        routersUndos: 0,
        fetch: async () => ({ ok: true, json: async () => ({ routers: [], revision: "rev-2", undos: 1 }) }),
        modalChrome: () => {
            const modal = makeNode("div");
            modals.push(modal);
            return { modal, detach() { modal.dataset.detached = "1"; } };
        },
    };
    sandbox.post = async (path, body) => {
        posts.push({ path, body });
        // Respuesta plausible para ambos imports: routing (perfil completo),
        // router canónico (router suelto) y revisión/undos nuevos.
        return { routing: { version: 1, roles: {} }, router: body, revision: "rev-2", undos: 1 };
    };
    createContext(sandbox);
    runInContext(CLIENT_ROUTERS, sandbox);
    return { sandbox, posts, modals, get status() { return statusNode.textContent; } };
}

// ---------------------------------------------------------------------------
// 1. Cómputo del diff
// ---------------------------------------------------------------------------

test("computeImportRouterDiff marca «add» cuando el router no existe aún", () => {
    const { sandbox } = mountSandbox({ routers: [JSON.parse(JSON.stringify(SLOW_LANE))] });
    const profile = { format: "copilot-model-router-router-profile", router: JSON.parse(JSON.stringify(FAST_LANE)) };
    const diff = sandbox.computeImportRouterDiff(profile, sandbox.routers);
    assert.equal(diff.mode, "router");
    assert.deepEqual(plain(diff.entries), [
        { name: "fast-lane", action: "add", changes: [] },
        { name: "slow-lane", action: "keep", changes: [] },
    ]);
});

test("computeImportRouterDiff lista los cambios de campo contra el estado actual", () => {
    const current = JSON.parse(JSON.stringify(FAST_LANE));
    const { sandbox } = mountSandbox({ routers: [current] });
    const incoming = JSON.parse(JSON.stringify(FAST_LANE));
    incoming.displayName = "Fast lane v2";
    incoming.priority = 3;
    incoming.routes[0].models = ["custom/plan"];
    incoming.routes[1].enforcement = "required";
    incoming.routes.push({ name: "extra", models: ["custom/flash"] });
    incoming.routes.splice(incoming.routes.findIndex((route) => route.name === "planning"), 1);

    const diff = sandbox.computeImportRouterDiff({ router: incoming }, sandbox.routers);
    assert.equal(diff.entries.length, 1);
    const entry = diff.entries[0];
    assert.equal(entry.name, "fast-lane");
    assert.equal(entry.action, "update");
    const fields = plain(entry.changes.filter((c) => c.kind === "field" && !c.route).map((c) => c.field).sort());
    assert.deepEqual(fields, ["displayName", "priority"]);
    const routeChanges = entry.changes.filter((c) => c.route);
    assert.ok(routeChanges.some((c) => c.kind === "field" && c.route === "cheap-docs" && c.field === "models"
        && c.from === "custom/flash" && c.to === "custom/plan"));
    assert.ok(routeChanges.some((c) => c.kind === "route-added" && c.route === "extra" && c.to === "custom/flash"));
    assert.ok(routeChanges.some((c) => c.kind === "route-removed" && c.route === "planning" && c.from === "custom/think"));
});

test("computeImportRouterDiff marca «keep» cuando el perfil es idéntico al estado actual", () => {
    const current = JSON.parse(JSON.stringify(FAST_LANE));
    const { sandbox } = mountSandbox({ routers: [current] });
    const diff = sandbox.computeImportRouterDiff({ router: JSON.parse(JSON.stringify(FAST_LANE)) }, sandbox.routers);
    assert.deepEqual(plain(diff.entries), [{ name: "fast-lane", action: "keep", changes: [] }]);
});

test("computeImportProfileDiff clasifica add/update/keep y nunca promete borrados", () => {
    const { sandbox } = mountSandbox({ routers: [JSON.parse(JSON.stringify(FAST_LANE)), JSON.parse(JSON.stringify(SLOW_LANE))] });
    const updated = JSON.parse(JSON.stringify(FAST_LANE));
    updated.switching = "manual";
    const incoming = {
        format: "copilot-model-router-profile",
        version: 1,
        routing: { version: 1, roles: {} },
        routers: [updated, { version: 1, name: "brand-new", switching: "manual", routes: [] }],
    };
    const diff = sandbox.computeImportProfileDiff(incoming, sandbox.routers);
    assert.equal(diff.mode, "profile");
    const actions = Object.fromEntries(diff.entries.map((entry) => [entry.name, entry.action]));
    assert.deepEqual(actions, { "fast-lane": "update", "brand-new": "add", "slow-lane": "keep" });
    // slow-lane no está en el perfil: el servidor lo conserva, y el diff lo
    // refleja como «keep» (jamás «delete»).
    assert.ok(!diff.entries.some((entry) => entry.action === "delete"));
    const fast = diff.entries.find((entry) => entry.name === "fast-lane");
    assert.deepEqual(
        plain(fast.changes.filter((c) => c.kind === "field" && !c.route).map((c) => [c.field, c.from, c.to])),
        [["switching", "auto", "manual"]]
    );
});

// ---------------------------------------------------------------------------
// 2. Render del preview en el modal
// ---------------------------------------------------------------------------

test("el modal de router único pinta el preview diff antes de confirmar", () => {
    const { sandbox, modals } = mountSandbox({ routers: [JSON.parse(JSON.stringify(FAST_LANE))] });
    const incoming = JSON.parse(JSON.stringify(FAST_LANE));
    incoming.routes[0].models = ["custom/plan"];
    sandbox.confirmImportRouterProfile({ format: "copilot-model-router-router-profile", router: incoming });
    assert.equal(modals.length, 1);
    const text = collectText(modals[0]).join("\n");
    assert.match(text, /Preview de cambios/);
    assert.match(text, /actualizar router «fast-lane»/);
    assert.match(text, /ruta «cheap-docs» · pins: custom\/flash → custom\/plan/);
    // El botón de confirmar sigue existiendo después del preview.
    const buttons = walkButtons(modals[0]).map((b) => b.textContent);
    assert.ok(buttons.includes("Cancelar"));
    assert.ok(buttons.includes("Importar router"));
});

test("el modal de router único resume «sin cambios» cuando el perfil coincide", () => {
    const { sandbox, modals } = mountSandbox({ routers: [JSON.parse(JSON.stringify(FAST_LANE))] });
    sandbox.confirmImportRouterProfile({ format: "copilot-model-router-router-profile", router: JSON.parse(JSON.stringify(FAST_LANE)) });
    const text = collectText(modals[0]).join("\n");
    assert.match(text, /router «fast-lane» sin cambios \(se conserva\)/);
    assert.doesNotMatch(text, /actualizar router/);
});

test("el modal de perfil completo pinta el diff y no escribe nada hasta confirmar", async () => {
    const { sandbox, posts, modals } = mountSandbox({ routers: [JSON.parse(JSON.stringify(FAST_LANE))] });
    const profile = {
        format: "copilot-model-router-profile",
        version: 1,
        routing: { version: 1, roles: {} },
        routers: [JSON.parse(JSON.stringify(FAST_LANE)), { version: 1, name: "nuevo", switching: "manual", routes: [] }],
    };
    sandbox.confirmImportProfile(profile);
    assert.equal(posts.length, 0, "abrir el modal no puede escribir en el servidor");
    const text = collectText(modals[0]).join("\n");
    assert.match(text, /Preview de cambios/);
    assert.match(text, /crear router «nuevo»/);
    assert.match(text, /router «fast-lane» sin cambios \(se conserva\)/);
    // Confirmar sí aplica el import: POST /routers/import con baseRevision.
    const go = walkButtons(modals[0]).find((b) => b.textContent === "Importar y reemplazar");
    assert.ok(go, "el botón de confirmar debe seguir presente tras el preview");
    await go.onclick();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, "/routers/import");
    assert.equal(posts[0].body.baseRevision, "rev-1");
});

// ---------------------------------------------------------------------------
// 3. Modal de importación bulk (issue #765): reutiliza el preview de #747
// ---------------------------------------------------------------------------

test("el modal bulk pinta el preview diff por ítem y no escribe hasta confirmar", async () => {
    const { sandbox, posts, modals } = mountSandbox({ routers: [JSON.parse(JSON.stringify(FAST_LANE))] });
    const updated = JSON.parse(JSON.stringify(FAST_LANE));
    updated.priority = 9;
    const profile = {
        format: "copilot-model-router-bulk-router-profile",
        version: 1,
        exportedAt: "2026-01-01T00:00:00.000Z",
        routers: [updated, JSON.parse(JSON.stringify(SLOW_LANE))],
    };
    sandbox.confirmImportBulkProfile(profile);
    assert.equal(posts.length, 0, "abrir el modal bulk no puede escribir en el servidor");
    assert.equal(modals.length, 1);
    const text = collectText(modals[0]).join("\n");
    assert.match(text, /Preview de cambios/);
    // fast-lane existe y cambia prioridad → «update» con el detalle de campo.
    assert.match(text, /actualizar router «fast-lane»/);
    assert.match(text, /prioridad: 1 → 9/);
    // slow-lane no existe → «add» aunque el lote sea de otros routers.
    assert.match(text, /crear router «slow-lane»/);
    const buttons = walkButtons(modals[0]).map((b) => b.textContent);
    assert.ok(buttons.includes("Cancelar"));
    assert.ok(buttons.includes("Importar lote"));
    // Confirmar sí aplica el import: POST /routers/import-bulk con baseRevision.
    const go = walkButtons(modals[0]).find((b) => b.textContent === "Importar lote");
    assert.ok(go, "el botón de confirmar debe seguir presente tras el preview");
    await go.onclick();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, "/routers/import-bulk");
    assert.equal(posts[0].body.baseRevision, "rev-1");
});

test("el modal bulk resume «sin cambios» cuando el lote coincide con el estado", () => {
    const { sandbox, modals } = mountSandbox({ routers: [JSON.parse(JSON.stringify(FAST_LANE))] });
    const profile = {
        format: "copilot-model-router-bulk-router-profile",
        version: 1,
        exportedAt: "2026-01-01T00:00:00.000Z",
        routers: [JSON.parse(JSON.stringify(FAST_LANE))],
    };
    sandbox.confirmImportBulkProfile(profile);
    const text = collectText(modals[0]).join("\n");
    assert.match(text, /Todo coincide con el estado actual/);
    assert.match(text, /router «fast-lane» sin cambios \(se conserva\)/);
    assert.doesNotMatch(text, /actualizar router/);
});

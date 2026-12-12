// Issue #917: accessibility fixes pinned by behavior, not by golden bytes.
// The catalog fragment and the scatter plot run through the same vm pattern as
// catalog-search-perf.test.mjs: CORE_DOM provides the real el/svgEl/clear
// helpers, and the surrounding globals (catalog, state, L…) are stubs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_DOM } from "../renderer/core-dom.mjs";
import { CLIENT_CATALOG } from "../renderer/client-catalog.mjs";
// Issue #963 (round 2): renderScatter moved out of client-bench.mjs into the
// on-demand bench-panel chunk (/panels/bench-panel.js).
import { CLIENT_BENCH_PANEL } from "../renderer/client-bench-panel.mjs";
import { CLIENT_COMPARE } from "../renderer/client-compare.mjs";
import { CLIENT_HISTORY } from "../renderer/client-history.mjs";
import { CLIENT_GUIDE } from "../renderer/client-guide.mjs";
import { CLIENT_HEALTH } from "../renderer/client-health.mjs";
import { CLIENT_MODAL } from "../renderer/client-modal.mjs";
import { CLIENT_ROUTERS } from "../renderer/client-routers.mjs";
import { barTopHtml, benchHtml, guideHtml, routersHtml } from "../renderer/body-strings.mjs";
import { STYLES } from "../renderer/styles.mjs";

const L = (es) => es;

function makeNode(tag) {
    const node = {
        tag,
        children: [],
        attrs: {},
        style: {},
        dataset: {},
        textContent: "",
        parentNode: null,
        append(...items) {
            for (const item of items) {
                if (!item) continue;
                item.parentNode = node;
                node.children.push(item);
            }
        },
        setAttribute(name, value) { node.attrs[name] = String(value); },
        getAttribute(name) { return name in node.attrs ? node.attrs[name] : null; },
        replaceChildren(...items) {
            for (const c of node.children) c.parentNode = null;
            node.children = [];
            node.append(...items);
        },
        get lastChild() { return node.children.length ? node.children[node.children.length - 1] : null; },
        focus() { node.focuses = (node.focuses || 0) + 1; },
        addEventListener() {},
    };
    return node;
}

function walk(node, fn) {
    fn(node);
    for (const child of node.children || []) walk(child, fn);
}

function collect(root, tag) {
    const out = [];
    walk(root, (n) => { if (n.tag === tag) out.push(n); });
    return out;
}

function makeDocument(ids) {
    const nodes = new Map();
    for (const id of ids) nodes.set(id, makeNode("div"));
    return {
        nodes,
        getElementById: (id) => (nodes.has(id) ? nodes.get(id) : null),
        createElement: (tag) => makeNode(tag),
        createElementNS: (_ns, tag) => makeNode(tag),
    };
}

const catalogStub = [
    {
        id: "anthropic", label: "Anthropic", models: [
            { id: "claude-fable-5", label: "Fable 5", vendor: "Anthropic", vendorSource: "runtime", tier: "premium", context: 200000, bench: { total: 62 }, external: true },
            { id: "claude-haiku-5.5", label: "Haiku 5.5", vendor: "Anthropic", vendorSource: "snapshot", curated: true, tier: "low", context: 200000, bench: null },
        ],
    },
    {
        id: "copilot", label: "GitHub Copilot", models: [
            { id: "gpt-6.2-sol", label: "Sol", vendor: "OpenAI", vendorSource: "runtime", tier: "premium", context: 400000, bench: { total: 70 } },
        ],
    },
];

function mountCatalog() {
    const document = makeDocument([
        "catalogTable", "catalogSub", "catalogMeta", "catalogDiagnostics", "providerLabelsEditor",
    ]);
    const sandbox = {
        console,
        document,
        L,
        filters: { search: "" },
        catalog: catalogStub,
        catalogFilter: (models) => models.slice(),
        allModels: () => catalogStub.flatMap((group) => group.models),
        catalogSnapshot: { source: "live" },
        catalogDiagnostics: {
            fetchedAt: Date.now(), modelCount: 3,
            providers: ["anthropic", "copilot"], degraded: [], disabledProviders: ["deprecated-provider"],
        },
        state: {
            roles: { orchestrate: { model: "gpt-6.2-sol" } },
            subagents: { agents: { reviewer: { model: "claude-haiku-5.5", modelPolicy: "required" } } },
            routing: { providerLabels: { "opaque-provider": "BYOK · opaque-provider" } },
        },
        vendorColor: () => "#1f2328",
        vendorOf: (model) => model.vendor || "vendor",
        tierChip: (tier) => makeNode("span"),
        contextLabel: () => "200k",
        num: (n) => String(n),
        renderCostEstimate: () => {},
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_CATALOG, sandbox);
    return { sandbox, document };
}

test("catalog: every table header declares scope=col (#917)", () => {
    const { sandbox, document } = mountCatalog();
    sandbox.renderCatalog();
    const headers = [
        ...collect(document.nodes.get("catalogTable"), "th"),
        ...collect(document.nodes.get("catalogDiagnostics"), "th"),
    ];
    assert.ok(headers.length >= 12, `expected the catalog + diagnostics headers, got ${headers.length}`);
    for (const th of headers) {
        assert.equal(th.attrs.scope, "col", "cada th debe anunciar scope=col para lectores de pantalla");
    }
});

test("provider labels editor: inputs and icon buttons carry accessible names (#917)", () => {
    const { sandbox, document } = mountCatalog();
    sandbox.renderCatalog();
    sandbox.renderProviderLabelsEditor();
    const host = document.nodes.get("providerLabelsEditor");

    const inputs = collect(host, "input");
    assert.equal(inputs.length, 2, "el editor expone los dos campos de texto");
    for (const input of inputs) {
        assert.ok(input.attrs["aria-label"], "cada input necesita aria-label: el placeholder no es nombre accesible");
    }

    const buttons = collect(host, "button");
    const removeBtn = buttons.find((b) => b.textContent === "✕" && (b.attrs["aria-label"] || "").includes("opaque-provider"));
    assert.ok(removeBtn, "el botón ✕ de la lista existe");
    assert.ok(removeBtn.attrs["aria-label"].includes("opaque-provider"),
        `el aria-label del ✕ nombra al proveedor: ${removeBtn.attrs["aria-label"]}`);
    const renameBtn = buttons.find((b) => b.textContent === "✎");
    assert.ok(renameBtn, "el botón ✎ de renombrar existe para el label fallback");
    assert.ok(renameBtn.attrs["aria-label"], "el botón ✎ tiene nombre accesible");
});

test("scatter: the svg chart has role=img plus an aria-label (#917)", () => {
    const start = CLIENT_BENCH_PANEL.indexOf("function renderScatter()");
    const end = CLIENT_BENCH_PANEL.indexOf("function benchValue(row, key)");
    assert.ok(start >= 0 && end > start, "el bloque renderScatter se localiza en CLIENT_BENCH_PANEL");

    const document = makeDocument(["scatter", "scatterLegend"]);
    const sandbox = {
        console,
        document,
        SVG_NS: "http://www.w3.org/2000/svg",
        L,
        vendorColor: () => "#1f2328",
        vendorOf: (model) => model.vendor,
        money: (n) => `$${n}`,
        num: (n) => String(n),
        renderProfile: () => {},
        selectedId: "",
        scatterPoints: () => [
            { id: "a", label: "A", vendor: "Anthropic", external: true, blendedCost: 3, bench: { total: 60 } },
            { id: "b", label: "B", vendor: "OpenAI", external: false, blendedCost: 0.15, bench: { total: 70 } },
        ],
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_BENCH_PANEL.slice(start, end), sandbox);
    sandbox.renderScatter();

    const svgs = collect(document.nodes.get("scatter"), "svg");
    assert.equal(svgs.length, 1, "el render produce un único svg");
    assert.equal(svgs[0].attrs.role, "img");
    assert.ok(svgs[0].attrs["aria-label"], "el svg role=img necesita nombre accesible");
});

// ---------------------------------------------------------------------------
// Issue #938: a11y wave 2 — paneles Routers, Historial y Salud.
// ---------------------------------------------------------------------------

test("historial: la lista de entradas anuncia role/aria-label y su status es live (#938)", () => {
    const document = makeDocument(["routerHistoryList", "routerHistoryStatus"]);
    const sandbox = {
        console,
        document,
        L,
        routerHistory: {
            entries: [
                { at: "2026-12-10T10:00:00.000Z", event: "save", router: "default" },
                { at: "2026-12-09T09:00:00.000Z", event: "apply", router: null },
            ],
            undos: 3,
            persistence: { cap: 50 },
        },
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_HISTORY, sandbox);
    sandbox.renderRouterHistory();

    const host = document.nodes.get("routerHistoryList");
    assert.equal(host.attrs.role, "list", "el <ul> necesita rol de lista explícito (el CSS quita las viñetas)");
    assert.equal(host.attrs["aria-label"], "Entradas del historial de routers");
    const items = collect(host, "li");
    assert.equal(items.length, 2, "una <li> por entrada");
    assert.ok(items[0].textContent.includes("save"), "la fila nombra el evento");
    assert.ok(document.nodes.get("routerHistoryStatus").textContent.includes("2"),
        "el status resume el conteo de entradas");
});

test("historial: el modal de restaurar nombra ambos botones y enfoca «Restaurar» (#938)", () => {
    const document = makeDocument([]);
    const modal = makeNode("div");
    const sandbox = {
        console,
        document,
        L,
        routerHistory: null,
        modalChrome: () => ({ modal, detach: () => {} }),
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_HISTORY, sandbox);
    sandbox.restoreHistorySnapshot();

    const buttons = collect(modal, "button");
    assert.equal(buttons.length, 2, "el modal expone Cancelar + Restaurar");
    for (const button of buttons) {
        assert.equal(button.type, "button", "todo botón del modal es type=button");
        assert.ok(button.textContent.length > 0, "cada botón lleva nombre accesible por texto");
    }
    const go = buttons.find((b) => b.textContent === "Restaurar");
    assert.ok(go, "el botón destructivo se llama Restaurar");
    assert.equal(go.focuses, 1, "el foco viaja al confirm button al abrir el modal");
    const cancel = buttons.find((b) => b.textContent === "Cancelar");
    assert.ok(cancel.focuses === undefined, "el foco no queda en Cancelar");
});

test("salud: el panel es una tabla semántica con caption, th scope=row y aria-describedby (#964)", () => {
    const document = makeDocument(["routerHealth"]);
    const sandbox = {
        console,
        document,
        L,
        state: { roles: { orchestrate: { model: "gpt-6.2-sol" } }, subagents: {} },
        failoverTrail: null,
        failoverTrailParts: () => ({ servedBy: "server", fallbackUsed: false, attempts: [] }),
        routerHealthDrift: { checked: true, stale: [] },
        routerHealthMetrics: null,
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_HEALTH, sandbox);
    sandbox.renderRouterHealth();

    const host = document.nodes.get("routerHealth");
    assert.equal(host.attrs["aria-live"], "polite",
        "el refresco del panel se anuncia sin interrumpir");
    const [table] = collect(host, "table");
    assert.ok(table, "el panel renderiza una <table> nativa (semántica de tabla, sin role redundante)");
    assert.equal(table.className, "health-table");
    assert.equal(table.attrs["aria-describedby"], "routerHealthDesc",
        "la tabla referencia el párrafo de contexto #routerHealthDesc");
    const [caption] = collect(table, "caption");
    assert.ok(caption && caption.textContent.trim().length > 0,
        "la tabla tiene <caption> como nombre accesible");
    const rows = collect(table, "tr");
    assert.equal(rows.length, 4, "una fila por métrica de salud");
    let pinsListed = false;
    for (const row of rows) {
        const [th] = collect(row, "th");
        const [td] = collect(row, "td");
        assert.ok(th && th.textContent.trim().length > 0, "cada fila tiene th con etiqueta");
        assert.equal(th.attrs.scope, "row", "cada th declara scope=row (encabezado de fila asociado)");
        assert.ok(td && td.textContent.trim().length > 0, "cada td tiene texto (ausente = «n/a»)");
        if (td.textContent.includes("gpt-6.2-sol")) pinsListed = true;
    }
    assert.ok(pinsListed, "los pins activos se listan en su fila");
});

test("salud: los controles del panel tienen nombre accesible y la tabla enlaza su descripción (#964)", () => {
    // El panel Salud no tiene controles propios: su único control asociado es
    // el botón global «Actualizar datos» de la barra superior, cuyo nombre
    // accesible sale del texto visible bilingüe. Aquí se fijan las dos piezas
    // estáticas que el runtime consume: el botón nombrado y #routerHealthDesc.
    const routers = routersHtml();
    assert.match(routers, /id="routerHealthDesc"/,
        "el párrafo de contexto existe con el id que referencia aria-describedby");
    const bar = barTopHtml();
    const refresh = /<button id="refresh"><span class="ie">Actualizar datos<\/span><span class="ien">Refresh data<\/span><\/button>/.exec(bar);
    assert.ok(refresh, "el botón «Actualizar datos» lleva texto visible como nombre accesible");
    // La tabla runtime referencia el id que de verdad existe en el HTML estático.
    const document = makeDocument(["routerHealth"]);
    const sandbox = {
        console,
        document,
        L,
        state: { roles: {}, subagents: {} },
        failoverTrail: null,
        failoverTrailParts: () => ({ servedBy: null, fallbackUsed: null, attempts: null }),
        routerHealthDrift: null,
        routerHealthMetrics: null,
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_HEALTH, sandbox);
    sandbox.renderRouterHealth();
    const [table] = collect(document.nodes.get("routerHealth"), "table");
    assert.ok(routers.includes(`id="${table.attrs["aria-describedby"]}"`),
        "aria-describedby apunta a un id presente en el body estático");
    // Barrido genérico de la política #946 sobre el host renderizado.
    assertSweep(document.nodes.get("routerHealth"), "salud");
});

function mountRoutersTab(routers, localeL = L) {
    const document = makeDocument(["routersList", "routerEditor", "routersUndoInfo"]);
    const sandbox = {
        console,
        document,
        L: localeL,
        routers,
        routersRevision: 7,
        routersUndos: 2,
        state: { activeRouter: routers.length ? { name: routers[0].name } : null },
        effortLevels: ["low", "high"],
        modelPolicies: ["preferred", "required"],
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_ROUTERS, sandbox);
    return { sandbox, document };
}

const routersFixture = [
    {
        name: "default", displayName: "Por defecto", switching: "manual", priority: 0,
        routes: [{ name: "fast", models: ["gpt-6.2-sol"], effort: "", when: "", guidance: "", enforcement: "preferred" }],
    },
    {
        name: "legacy", switching: "auto", priority: 1,
        routes: [
            { name: "a", models: ["m1"], effort: "low", when: "w", guidance: "g", enforcement: "required" },
            { name: "b", models: ["m2"], effort: "", when: "", guidance: "", enforcement: "preferred" },
        ],
    },
];

test("routers: la pila de tarjetas es una lista ARIA con un listitem por router (#938)", () => {
    const { sandbox, document } = mountRoutersTab(routersFixture);
    sandbox.renderRouters();

    const host = document.nodes.get("routersList");
    assert.equal(host.attrs.role, "list");
    assert.equal(host.attrs["aria-label"], "Routers guardados");
    const cards = host.children.filter((child) => child.attrs.role === "listitem");
    assert.equal(cards.length, routersFixture.length, "una <card> role=listitem por router");
    assert.ok(collect(cards[0], "strong").some((s) => s.textContent.includes("Por defecto")),
        "la tarjeta anuncia el displayName");

    // Sin routers el host deja de anunciarse como lista (solo el mensaje).
    const empty = mountRoutersTab([]);
    empty.sandbox.renderRouters();
    assert.equal(empty.document.nodes.get("routersList").attrs.role, "presentation");
});

test("routers: cada fila de ruta es un grupo ARIA nombrado y sus campos tienen <label> (#938)", () => {
    const { sandbox, document } = mountRoutersTab(routersFixture);
    sandbox.renderRouterEditor(routersFixture[1]);

    const host = document.nodes.get("routerEditor");
    const groups = collect(host, "div").filter((n) => n.attrs.role === "group");
    assert.equal(groups.length, 2, "una fila por ruta del router editado");
    assert.equal(groups[0].attrs["aria-label"], "Ruta 1");
    assert.equal(groups[1].attrs["aria-label"], "Ruta 2");

    // Todo input/select dentro del editor queda envuelto en un <label>
    // (nombre accesible por ancestro) — wave 1 (#925) ya lo fijaba para el
    // editor; esto lo exige también para las filas de ruta.
    for (const field of [...collect(host, "input"), ...collect(host, "select")]) {
        let labeled = Boolean(field.attrs["aria-label"]);
        let node = field;
        while (node && !labeled) {
            if (node.tag === "label") labeled = true;
            node = node.parentNode;
        }
        assert.ok(labeled, `el campo <${field.tag}> necesita nombre accesible`);
    }

    // Botones del panel: nombre accesible por texto o aria-label.
    for (const button of collect(host, "button")) {
        assert.ok(button.textContent.length > 0 || button.attrs["aria-label"],
            "todo botón del editor tiene nombre accesible");
    }
});

test("routers: quitar una ruta devuelve el foco al botón «+ Añadir ruta» (#938)", () => {
    // Editor en modo «nuevo router»: el draft se conserva entre repintados,
    // así que el splice + re-render deja la fila quitada de verdad.
    const { sandbox, document } = mountRoutersTab([]);
    sandbox.renderRouterEditor(null);
    const host = document.nodes.get("routerEditor");
    const addBtn = collect(host, "button").find((b) => b.textContent === "+ Añadir ruta");
    assert.ok(addBtn, "el editor expone «+ Añadir ruta»");
    addBtn.onclick();

    const host2 = document.nodes.get("routerEditor");
    const removeBtns = collect(host2, "button").filter((b) => b.textContent === "Quitar ruta");
    assert.equal(removeBtns.length, 2, "tras añadir hay dos filas con «Quitar ruta»");

    // El botón pulsado vive en el árbol; tras el splice+repintado el renderer
    // busca «routerAddRoute» por id para recuperar el foco de teclado.
    const addStub = makeNode("button");
    document.nodes.set("routerAddRoute", addStub);
    removeBtns[0].onclick();

    assert.equal(addStub.focuses, 1, "tras quitar la fila el foco vuelve a «+ Añadir ruta»");
    const groupsAfter = collect(document.nodes.get("routerEditor"), "div").filter((n) => n.attrs.role === "group");
    assert.equal(groupsAfter.length, 1, "queda una sola fila de ruta");
});

test("routers: quitar/añadir ruta conserva el modo edición y el originalName (#956)", () => {
    // Regresión de la review del round 37: «Quitar ruta»/«+ Añadir ruta»
    // repintaban con renderRouterEditor(null), que reseteaba a «Nuevo router»
    // y guardaba sin originalName — renombrar tras quitar una ruta dejaba el
    // fichero anterior huérfano (#146). El draft marca el modo edición.
    const { sandbox, document } = mountRoutersTab(routersFixture);
    const posts = [];
    sandbox.post = async (path, body) => { posts.push({ path, body }); return { revision: "rev-956" }; };
    sandbox.fetch = async () => { throw new Error("sin red en el sandbox"); };
    sandbox.renderAll = () => {};

    sandbox.renderRouterEditor(routersFixture[1]);
    let host = document.nodes.get("routerEditor");
    assert.ok(collect(host, "h3").some((n) => n.textContent === "Editar router"), "arranca en modo edición");
    assert.equal(collect(host, "input")[0].disabled, true, "el nombre está fijo en modo edición");

    // Quitar una ruta: el repintado debe seguir en modo edición.
    const removeBtns = collect(host, "button").filter((b) => b.textContent === "Quitar ruta");
    removeBtns[0].onclick();
    host = document.nodes.get("routerEditor");
    assert.ok(collect(host, "h3").some((n) => n.textContent === "Editar router"),
        "quitar ruta no resetea a «Nuevo router»");
    assert.equal(collect(host, "input")[0].disabled, true, "el nombre sigue fijo tras quitar ruta");
    assert.equal(collect(host, "div").filter((n) => n.attrs.role === "group").length, 1,
        "queda una sola ruta tras quitar");

    // Añadir otra ruta: mismo requisito.
    collect(host, "button").find((b) => b.textContent === "+ Añadir ruta").onclick();
    host = document.nodes.get("routerEditor");
    assert.ok(collect(host, "h3").some((n) => n.textContent === "Editar router"),
        "añadir ruta no resetea a «Nuevo router»");

    // Escenario #146: renombrar tras quitar/añadir y guardar. El draft
    // recuerda el nombre original, así que el POST informa de originalName y
    // el servidor retira el fichero previo en vez de dejarlo huérfano.
    sandbox.routerEditorDraft.name = "legacy-v2";
    const saveBtn = collect(host, "button").find((b) => b.textContent === "Guardar cambios");
    assert.ok(saveBtn, "el botón primario sigue siendo «Guardar cambios»");
    saveBtn.onclick();
    assert.equal(posts.length, 1, "el guardado emite un único POST");
    assert.equal(posts[0].path, "/routers/save");
    assert.equal(posts[0].body.name, "legacy-v2");
    assert.equal(posts[0].body.originalName, "legacy",
        "originalName sobrevive a los repintados de quitar/añadir ruta");
    assert.deepEqual(posts[0].body.routes.map((r) => r.name), ["b"],
        "el splice y el push del draft se conservan en el guardado");
});

test("routers: ▲/▼ devuelve el foco al botón del mismo sentido tras reordenar (#982)", async () => {
    // Wave 4 (round 39): el repintado de moveRouter destruía el botón pulsado
    // y el foco caía a <body> (hallazgo 5 de #938, mismo patrón que arregló
    // #962 en el comparador). Tres routers para que el destino nunca esté en
    // un extremo deshabilitado.
    const three = [
        { ...routersFixture[0], priority: 1 },
        { ...routersFixture[1], priority: 2 },
        {
            name: "extra", switching: "manual", priority: 3,
            routes: [{ name: "a", models: ["m1"], effort: "", when: "", guidance: "", enforcement: "preferred" }],
        },
    ];
    const { sandbox, document } = mountRoutersTab(three);
    sandbox.post = async () => ({ revision: "rev-982" });
    sandbox.fetch = async () => { throw new Error("sin red en el sandbox"); };
    sandbox.renderAll = () => sandbox.renderRouters();
    sandbox.refreshRoutersFromServer = async () => "";
    // El repintado crea botones nuevos y el getElementById del stub solo
    // conoce el mapa estático de ids: además se busca en el árbol renderizado
    // por attrs.id (misma técnica que el stub de querySelectorAll de #962).
    const listHost = document.nodes.get("routersList");
    const origGet = document.getElementById;
    document.getElementById = (id) => {
        const direct = origGet(id);
        if (direct) return direct;
        let found = null;
        walk(listHost, (n) => { if (!found && n.attrs && n.attrs.id === id) found = n; });
        return found;
    };
    sandbox.renderRouters();

    assert.ok(document.getElementById("routerMoveDown0"), "la primera tarjeta expone «routerMoveDown0»");
    await sandbox.moveRouter(0, 1);

    assert.equal(sandbox.routers.map((r) => r.name).join(","), "legacy,default,extra",
        "el reorden surte efecto");
    const down1 = document.getElementById("routerMoveDown1");
    assert.ok(down1, "tras repintar existe «routerMoveDown1» en la nueva posición");
    assert.equal(down1.focuses, 1, "el foco vuelve al «▼ Bajar» en la nueva posición");

    // Segunda subida: desincronizamos las prioridades locales para que
    // persistRouterOrder vuelva a guardar y repintar (como tras un guardado
    // real). El destino (índice 0) deja «▲ Subir» deshabilitado, así que el
    // foco cae en el fallback «▼ Bajar» de la misma tarjeta.
    sandbox.routers.forEach((r) => { r.priority = 0; });
    await sandbox.moveRouter(1, -1);
    const up0 = document.getElementById("routerMoveUp0");
    assert.equal(up0.disabled, true, "en el extremo «▲ Subir» queda deshabilitado");
    const down0 = document.getElementById("routerMoveDown0");
    assert.ok(down0, "tras repintar existe «routerMoveDown0» en la nueva posición");
    assert.equal(down0.focuses, 1, "el foco vuelve al control de reorden de la tarjeta movida");
});

test("routers: la casilla de export en lote incluye el nombre del router en su nombre accesible (#982)", () => {
    // Wave 4 (round 39): antes todas las tarjetas repetían «incluir en el
    // export en lote» y un lector de pantalla no distinguía la casilla
    // (WCAG 4.1.2 / 2.4.6).
    const { sandbox, document } = mountRoutersTab(routersFixture);
    sandbox.renderRouters();

    const spans = collect(document.nodes.get("routersList"), "span").map((s) => s.textContent);
    assert.ok(spans.includes("incluir «Por defecto» en el export en lote"),
        "la tarjeta con displayName nombra al router");
    assert.ok(spans.includes("incluir «legacy» en el export en lote"),
        "la tarjeta sin displayName nombra al router por name");
    // Regla dura del renderer: DOM APIs/textContent, nunca innerHTML.
    assert.ok(!/\.\s*innerHTML\s*=/.test(CLIENT_ROUTERS),
        "el chunk de routers no asigna innerHTML");
});

test("routers i18n: la variante EN anuncia «include «…» in bulk export» (#982)", () => {
    const { sandbox, document } = mountRoutersTab(routersFixture, (es, en) => en);
    sandbox.renderRouters();

    const spans = collect(document.nodes.get("routersList"), "span").map((s) => s.textContent);
    assert.ok(spans.includes("include «Por defecto» in bulk export"),
        "EN: la tarjeta con displayName anuncia el nombre");
    assert.ok(spans.includes("include «legacy» in bulk export"),
        "EN: la tarjeta sin displayName anuncia el name");
});

test("paneles: la paleta usada cumple contraste AA (WCAG 2.1) sobre el fondo del panel (#938)", () => {
    function luminance(hex) {
        const value = hex.replace("#", "");
        const [r, g, b] = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) / 255)
            .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    function ratio(fg, bg) {
        const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
        return (hi + 0.05) / (lo + 0.05);
    }
    // Tokens de texto usados por los paneles Routers/Historial/Salud sobre el
    // fondo claro del panel (#ffffff, fallback del theme fuera de VS Code).
    const pairs = [
        ["#1f2328", "texto por defecto"],
        ["#59636e", "texto muted"],
        ["#1a7f37", "verde ok/tone"],
        ["#cf222e", "rojo danger/tone"],
        ["#9a6700", "ámbar warn/tone"],
    ];
    for (const [hex, label] of pairs) {
        assert.ok(STYLES.includes(hex), `el token ${hex} (${label}) sigue en la paleta; si cambió, recalcula el ratio`);
        const value = ratio(hex, "#ffffff");
        assert.ok(value >= 4.5, `${label} ${hex} sobre #ffffff: ratio ${value.toFixed(2)} < 4.5 (AA texto normal)`);
    }
});

// ---------------------------------------------------------------------------
// Issue #946: chequeo estructural automatizado de la política a11y. Los tests
// de arriba fijan casos concretos; este barrido aplica invariantes genéricos a
// todos los paneles (wave 1 #925 y wave 2 #938): todo botón con nombre
// accesible, todo campo con nombre, toda lista anunciada, todo grupo nombrado,
// y el foco inicial de los modales en la acción primaria. Si se elimina un
// aria-label o un rol de cualquier panel, este barrido falla.
// ---------------------------------------------------------------------------

function accessibleName(node) {
    const text = (node.textContent || "").trim();
    return text || (node.attrs && node.attrs["aria-label"]) || "";
}

function ancestorHasRole(node, role) {
    let current = node.parentNode;
    while (current) {
        if (current.attrs && current.attrs.role === role) return true;
        current = current.parentNode;
    }
    return false;
}

// Invariante genérica: botones con nombre accesible (texto o aria-label) y
// campos con nombre (aria-label o <label> ancestro).
function assertSweep(root, panelName) {
    for (const button of collect(root, "button")) {
        assert.ok(accessibleName(button).length > 0,
            `${panelName}: el botón «${button.textContent}» necesita nombre accesible (texto o aria-label)`);
    }
    for (const field of [...collect(root, "input"), ...collect(root, "select"), ...collect(root, "textarea")]) {
        let labeled = Boolean(field.attrs && field.attrs["aria-label"]);
        let node = field;
        while (node && !labeled) {
            if (node.tag === "label") labeled = true;
            node = node.parentNode;
        }
        assert.ok(labeled, `${panelName}: el campo <${field.tag}> necesita nombre accesible`);
    }
}

// Invariante genérica de roles: role=list anuncia qué lista, cada role=listitem
// vive dentro de un role=list y cada role=group lleva aria-label.
function assertRoleSweep(root, panelName) {
    walk(root, (n) => {
        if (!n.attrs) return;
        if (n.attrs.role === "list") {
            assert.ok(n.attrs["aria-label"], `${panelName}: el role=list anuncia qué lista (aria-label)`);
        }
        if (n.attrs.role === "listitem") {
            assert.ok(ancestorHasRole(n, "list"), `${panelName}: el role=listitem vive dentro de un role=list`);
        }
        if (n.attrs.role === "group") {
            assert.ok(n.attrs["aria-label"], `${panelName}: el role=group lleva aria-label`);
        }
    });
}

test("sweep wave 1 (catálogo): botones y campos con nombre, th con scope=col (#946)", () => {
    const { sandbox, document } = mountCatalog();
    sandbox.renderCatalog();
    sandbox.renderProviderLabelsEditor();

    for (const hostId of ["catalogTable", "catalogDiagnostics", "providerLabelsEditor"]) {
        const root = document.nodes.get(hostId);
        assertSweep(root, `catálogo/${hostId}`);
        for (const th of collect(root, "th")) {
            assert.equal(th.attrs.scope, "col", `catálogo/${hostId}: cada th anuncia scope=col`);
        }
    }
});

test("sweep wave 2 (routers): listas anunciadas, grupos nombrados, botones con nombre (#946)", () => {
    const { sandbox, document } = mountRoutersTab(routersFixture);
    sandbox.renderRouters();
    sandbox.renderRouterEditor(routersFixture[1]);

    for (const hostId of ["routersList", "routerEditor"]) {
        const root = document.nodes.get(hostId);
        assertSweep(root, `routers/${hostId}`);
        assertRoleSweep(root, `routers/${hostId}`);
    }
    // El host de la pila es la lista Anunciada (además del sweep genérico).
    const host = document.nodes.get("routersList");
    assert.equal(host.attrs.role, "list");
    assert.ok(host.attrs["aria-label"].length > 0, "routers/routersList: aria-label presente");
});

test("sweep wave 2 (historial): la lista de entradas cumple los roles genéricos (#946)", () => {
    const document = makeDocument(["routerHistoryList", "routerHistoryStatus"]);
    const sandbox = {
        console,
        document,
        L,
        routerHistory: {
            entries: [{ at: "2026-12-10T10:00:00.000Z", event: "save", router: "default" }],
            undos: 0,
            persistence: { cap: 50 },
        },
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_HISTORY, sandbox);
    sandbox.renderRouterHistory();

    const host = document.nodes.get("routerHistoryList");
    assertSweep(host, "historial/routerHistoryList");
    assertRoleSweep(host, "historial/routerHistoryList");
});

test("modal de revisión: el diálogo anuncia role/aria-modal y el foco inicial va a «Aplicar» (#946)", () => {
    const body = makeNode("body");
    const document = {
        body,
        activeElement: null,
        addEventListener() {},
        removeEventListener() {},
        getElementById: () => null,
        createElement: (tag) => makeNode(tag),
        createElementNS: (_ns, tag) => makeNode(tag),
    };
    const sandbox = { console, document, L, discardPending: () => {}, doSave: () => {} };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_MODAL, sandbox);
    sandbox.openReviewModal([
        { key: "roles", title: "Roles", rows: [{ label: "orchestrate · model", before: "a", after: "b" }] },
    ], { title: "Revisar cambios", onConfirm: () => {} });

    const modal = body.children[0].children[0]; // backdrop > modal
    assert.equal(modal.attrs.role, "dialog", "el modal es un role=dialog");
    assert.equal(modal.attrs["aria-modal"], "true");
    assert.equal(modal.attrs["aria-label"], "Revisar cambios", "el diálogo anuncia su título");

    const buttons = collect(modal, "button");
    const close = buttons.find((b) => b.textContent === "✕");
    assert.ok(close && close.attrs["aria-label"], "el botón ✕ del header se anuncia con aria-label");
    const cancel = buttons.find((b) => b.textContent === "Cancelar");
    const confirm = buttons.find((b) => b.textContent === "Aplicar");
    assert.ok(cancel && confirm, "el modal expone Cancelar + Aplicar");

    // Orden de foco coherente: cerrar (header) → cancelar → acción primaria.
    assert.ok(buttons.indexOf(close) < buttons.indexOf(cancel), "«✕» precede a «Cancelar» en el orden de foco");
    assert.ok(buttons.indexOf(cancel) < buttons.indexOf(confirm), "«Cancelar» precede a «Aplicar» en el orden de foco");
    assert.equal(confirm.focuses, 1, "el foco inicial aterriza en la acción primaria «Aplicar»");
    assert.equal(cancel.focuses, undefined, "el foco no queda en «Cancelar»");
    assert.equal(close.focuses, undefined, "el foco no queda en el botón de cerrar");
});

// ---------------------------------------------------------------------------
// Issue #962: a11y + i18n del panel comparador (/compare/models, #943). Mismo
// patrón vm que el resto del archivo: CORE_DOM aporta el()/clear() reales y
// el chunk CLIENT_COMPARE se evalúa sobre stubs (L, money, num, vendorColor).
// ---------------------------------------------------------------------------

const compareFixture = [
    {
        id: "provider-a/one", label: "One", vendor: "Alpha",
        cost: { input: 3, output: 15 }, latencyMs: 812,
        trend: { samples: 2, avg: 200, min: 100, max: 300, recent: [100, 300] },
    },
    {
        id: "provider-a/two", label: "Two", vendor: "Alpha",
        cost: { input: null, output: null }, latencyMs: null, trend: null,
    },
];

function mountCompare({ L: localeL = L } = {}) {
    const document = makeDocument(["compareWrap", "compareTable", "compareMeta"]);
    // El chunk re-enfoca la cabecera pulsada tras cada reordenación buscando
    // «#compareTable th.sortable»; el stub devuelve las th realmente renderizadas.
    document.querySelectorAll = () =>
        collect(document.nodes.get("compareTable"), "th")
            .filter((th) => String(th.className || "").includes("sortable"));
    const sandbox = {
        console,
        document,
        L: localeL,
        money: (n) => (n === null || n === undefined ? "—" : `$${n}`),
        num: (n) => String(n),
        vendorColor: () => "#1f2328",
        ROUTER_TOKEN: "test-token",
        fetch: async () => { throw new Error("sin red en el sandbox"); },
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_COMPARE, sandbox);
    sandbox.compareRows = compareFixture;
    return { sandbox, document };
}

function compareHeaders(document) {
    return collect(document.nodes.get("compareTable"), "th");
}

test("compare: las cabeceras ordenables announces role=button, tabindex y aria-sort (#962)", () => {
    const { sandbox, document } = mountCompare();
    sandbox.renderCompareTable();

    const headers = compareHeaders(document);
    assert.equal(headers.length, 6, "una th por columna (label/vendor/costes/latencia/tendencia)");
    for (const th of headers) {
        assert.equal(th.attrs.role, "button", "cada th ordenable es un role=button (no th nativo con click)");
        assert.equal(th.attrs.tabindex, "0", "cada th ordenable alcanza el foco por teclado");
        assert.ok(["none", "ascending", "descending"].includes(th.attrs["aria-sort"]),
            `aria-sort válido en «${th.textContent}»`);
        assert.ok(th.textContent.trim().length > 0, "cada th anuncia su columna por texto");
    }
    // Orden inicial: label ascendente, el resto sin orden.
    const label = headers.find((th) => th.textContent.startsWith("Modelo"));
    assert.equal(label.attrs["aria-sort"], "ascending");
    assert.equal(headers.filter((th) => th.attrs["aria-sort"] === "none").length, 5);
});

test("compare: Enter invierte el orden y devuelve el foco a la cabecera pulsada (#962)", () => {
    const { sandbox, document } = mountCompare();
    sandbox.renderCompareTable();

    const latency = compareHeaders(document).find((th) => th.textContent.startsWith("Latencia"));
    assert.ok(latency, "la columna Latencia existe");
    latency.onkeydown({ key: "Enter", preventDefault() {} });

    // Tras el re-render el foco viaja a la NUEVA th (la anterior quedó fuera del árbol).
    const after = compareHeaders(document).find((th) => th.textContent.startsWith("Latencia"));
    assert.ok(after !== latency, "el repintado reconstruye la cabecera");
    assert.equal(sandbox.compareSort.key, "latencyMs");
    assert.equal(sandbox.compareSort.dir, -1, "las columnas numéricas ordenan desc por defecto");
    assert.equal(after.attrs["aria-sort"], "descending", "la columna activa anuncia aria-sort=descending");
    assert.equal(after.focuses, 1, "el foco vuelve a la cabecera pulsada (orden de foco estable)");

    // Segundo Enter sobre la misma columna: invierte a ascendente.
    after.onkeydown({ key: " ", preventDefault() {} });
    const third = compareHeaders(document).find((th) => th.textContent.startsWith("Latencia"));
    assert.equal(sandbox.compareSort.dir, 1, "la barra espaciadora también activa y revierte");
    assert.equal(third.attrs["aria-sort"], "ascending");
});

test("compare: con medidas mixtas el meta explica «n/d» y el estado de la sonda (#962)", () => {
    const { sandbox, document } = mountCompare();
    sandbox.renderCompareTable();

    const wrap = document.nodes.get("compareWrap");
    const meta = document.nodes.get("compareMeta");
    assert.equal(wrap.hidden, false, "con datos la tabla se muestra");
    assert.ok(meta.textContent.includes("2 modelos comparados."), "el meta resume el conteo");
    assert.ok(meta.textContent.includes("«n/d» = sin medidas"),
        "con una fila medida el meta explica el «n/d» de las sin medidas");
    assert.ok(meta.textContent.includes("Tendencia calculada sobre el histórico persistido de latencia."),
        "con muestras persistidas el meta anuncia la tendencia");

    const cells = collect(document.nodes.get("compareTable"), "td").map((td) => td.textContent);
    assert.ok(cells.includes("n/d"), "la latencia sin medida se anuncia «n/d», nunca un NaN vacío");
    assert.ok(cells.some((text) => text.includes("2 muestras · media 200 ms (100–300)")),
        "la fila con histórico muestra muestras · media · min–max");
    assert.ok(cells.some((text) => text.includes("812 ms")), "la fila medida muestra su latencia");
    // Filas sólo por textContent: ni asignaciones de innerHTML ni sinks de HTML crudo
    // (la palabra aparece en los comentarios del chunk, por eso se busca la asignación).
    assert.ok(!/\.\s*innerHTML\s*=/.test(CLIENT_COMPARE), "el chunk del comparador no asigna innerHTML");
});

test("compare: sin datos el panel oculta la tabla y muestra la nota de reintento (#962)", () => {
    const { sandbox, document } = mountCompare();
    sandbox.compareRows = null;
    sandbox.renderCompareTable();

    assert.equal(document.nodes.get("compareWrap").hidden, true, "la tabla queda oculta");
    const meta = document.nodes.get("compareMeta");
    assert.equal(meta.hidden, false);
    assert.ok(meta.textContent.includes("no está disponible ahora mismo"),
        "el meta ofrece la nota de degradación con reintento");
});

// Issue #979: sparkline de texto sobre la cola del anillo persistido, decorativa
// (aria-hidden) con tooltip i18n; la celda conserva su nombre accesible textual.

test("compare #979: la columna tendencia añade la sparkline decorativa del anillo (#979)", () => {
    const { sandbox, document } = mountCompare();
    sandbox.renderCompareTable();

    const table = document.nodes.get("compareTable");
    const sparks = collect(table, "span").filter((span) => String(span.className || "") === "spark");
    assert.equal(sparks.length, 1, "solo la fila con histórico pintado lleva sparkline");
    const spark = sparks[0];
    assert.equal(spark.textContent, " ▁█", "min→▁ y max→█ en la rampa de 8 bloques");
    assert.equal(spark.attrs["aria-hidden"], "true", "la sparkline es decorativa para lectores de pantalla");
    assert.equal(spark.attrs.title, "Tendencia · últimas 2 muestras", "el tooltip i18n anuncia la ventana");
    // La celda trend conserva su texto accesible (la sparkline va como hijo).
    const trendCell = collect(table, "td").find((td) => td.children.includes(spark));
    assert.ok(trendCell, "la sparkline vive dentro de la celda de tendencia");
    assert.ok(trendCell.textContent.includes("2 muestras · media 200 ms (100–300)"),
        "el resumen textual de la tendencia sigue siendo el nombre accesible");
});

test("compare #979: sin trend o con menos de 2 samples no hay sparkline (#979)", () => {
    const { sandbox, document } = mountCompare({ L: (es, en) => en });
    sandbox.compareRows = [
        { id: "a/one", label: "One", vendor: null, cost: { input: null, output: null }, latencyMs: null, trend: null },
        { id: "a/two", label: "Two", vendor: null, cost: { input: null, output: null }, latencyMs: null,
          trend: { samples: 1, avg: 50, min: 50, max: 50, recent: [50] } },
        { id: "a/three", label: "Three", vendor: null, cost: { input: null, output: null }, latencyMs: null,
          trend: { samples: 3, avg: 200, min: 100, max: 300, recent: [100, 200, 300] } },
    ];
    sandbox.renderCompareTable();

    const sparks = collect(document.nodes.get("compareTable"), "span")
        .filter((span) => String(span.className || "") === "spark");
    assert.equal(sparks.length, 1, "solo la fila con >=2 samples del anillo dibuja sparkline");
    assert.equal(sparks[0].textContent, " ▁▅█", "la rampa de 3 muestras replica min/media/max");
    assert.equal(sparks[0].attrs.title, "Trend · last 3 samples", "el tooltip se traduce al inglés");
});

test("compare i18n: la variante EN anuncia las columnas y notas en inglés (#962)", () => {
    const { sandbox, document } = mountCompare({ L: (es, en) => en });
    sandbox.renderCompareTable();

    const headers = compareHeaders(document).map((th) => th.textContent);
    for (const expected of ["Model", "Vendor", "Input cost", "Output cost", "Latency", "Trend"]) {
        assert.ok(headers.some((text) => text.startsWith(expected)),
            `la cabecera «${expected}» se anuncia en inglés`);
    }
    const meta = document.nodes.get("compareMeta").textContent;
    assert.ok(meta.includes("2 models compared."), "el meta traducido cuenta los modelos");
    assert.ok(meta.includes("«n/d» = no measurements"), "el meta traducido explica el «n/a» de sin medidas");
    assert.ok(meta.includes("Trend computed from the persisted latency history."),
        "el meta traducido anuncia la tendencia");
    const cells = collect(document.nodes.get("compareTable"), "td").map((td) => td.textContent);
    assert.ok(cells.includes("n/a"), "el dato ausente se traduce «n/a»");
    assert.ok(cells.some((text) => text.includes("2 samples")), "el histórico se traduce «samples»");
});

test("sweep wave 3 (comparador): cabeceras ordenables y panel cumplen los roles genéricos (#962)", () => {
    const { sandbox, document } = mountCompare();
    sandbox.renderCompareTable();

    const root = document.nodes.get("compareTable");
    assertSweep(root, "comparador/compareTable");
    assertRoleSweep(root, "comparador/compareTable");
    // La columna vendor pinta el chip de color vía replaceChildren (nunca HTML):
    // el punto decorativo no debe quedar sin nombre ni romper el orden de foco.
    const vendorDots = collect(root, "span").filter((span) => String(span.className || "") === "dot");
    assert.ok(vendorDots.length > 0, "las filas vendor llevan su chip de color");
    for (const dot of vendorDots) {
        assert.equal(dot.textContent, "", "el chip es decorativo: el nombre lo aporta la celda");
    }
});

// ---------------------------------------------------------------------------
// Issue #993 (wave 5): sweep estructural de los paneles Comparativa y el
// Playground de la pestaña Guía (simulación en seco, #896). Mismo patrón vm
// que el resto del archivo: el comparador se evalúa con CORE_DOM + CLIENT_COMPARE
// (mountCompare) y el Playground con el init top-level de CLIENT_GUIDE, que
// nombra el grupo de controles vía L() cuando el chunk llega.
// ---------------------------------------------------------------------------

function mountPlayground({ fetchStub } = {}) {
    const document = makeDocument([
        "pgControls", "pgRun", "guideTabs", "pgRouter", "pgPrompt", "pgStatus", "pgResult",
    ]);
    // Los roles vienen del markup estático (guideHtml); el stub no parsea HTML.
    document.nodes.get("pgControls").attrs.role = "group";
    document.nodes.get("pgStatus").attrs.role = "status";
    const sandbox = {
        console,
        document,
        L,
        routers: [{ name: "legacy", displayName: "Legacy" }],
        friendlyError: (error) => `fallo: ${(error && error.message) || error}`,
    };
    createContext(sandbox);
    runInContext(CORE_DOM + "\n" + CLIENT_GUIDE, sandbox);
    // CORE_DOM trae su propio fetchWithTimeout (AbortController, red real); el
    // stub se asigna después para que runPlayground lo use al invocarse.
    sandbox.fetchWithTimeout = fetchStub || (async () => { throw new Error("sin red en el sandbox"); });
    return { sandbox, document };
}

test("sweep wave 5 (playground): campos con label, grupo nombrado y estado en región viva (#993)", () => {
    const html = guideHtml();
    // Cada campo del formulario declara su <label for> (1.3.1 / 4.1.2).
    for (const id of ["pgRouter", "pgPrompt"]) {
        assert.ok(html.includes(`<label for="${id}"`), `playground: existe <label for="${id}">`);
        assert.ok(html.includes(`id="${id}"`), `playground: existe el campo ${id}`);
    }
    // El grupo de controles declara su rol en el markup estático; el nombre lo
    // aporta el chunk vía L() (aria-label bilingüe; 1.3.1).
    assert.ok(html.includes(`<div class="pg-controls" id="pgControls" role="group">`),
        "playground: pg-controls declara role=group");
    // El estado anuncia la simulación de forma asíncrona (4.1.3).
    assert.ok(html.includes(`<span id="pgStatus" class="status" role="status">`),
        "playground: pgStatus anuncia cambios con role=status");

    const { sandbox, document } = mountPlayground();
    const controls = document.nodes.get("pgControls");
    assert.ok(controls.attrs["aria-label"],
        "playground: el chunk nombra el grupo con L() al llegar");
    assertRoleSweep(controls, "playground/pgControls");

    // Las opciones se construyen con el()/textContent — nunca innerHTML.
    sandbox.renderPlaygroundRouters();
    const options = collect(document.nodes.get("pgRouter"), "option");
    assert.equal(options.length, 2, "router activo + routers guardados");
    assert.ok(options.every((option) => String(option.textContent).length > 0),
        "cada option anuncia su texto");
    assert.ok(!/\.\s*innerHTML\s*=/.test(CLIENT_GUIDE), "el chunk de la guía no asigna innerHTML");
});

test("playground #993: la simulación anuncia el éxito y el error en la región de estado (#993)", async () => {
    const okMount = mountPlayground({
        fetchStub: async () => ({
            ok: true,
            json: async () => ({ router: "legacy", route: "execute", model: "gpt-6.2-sol", effort: "medium", reason: "Prueba" }),
        }),
    });
    okMount.document.nodes.get("pgPrompt").value = "revisar código";
    okMount.sandbox.runPlayground();
    // runPlayground no devuelve promesa: se espera a que drene la cadena .then.
    await new Promise((resolve) => { setTimeout(resolve, 10); });

    const status = okMount.document.nodes.get("pgStatus");
    assert.equal(status.attrs.role, "status", "el estado es una región de anuncios");
    assert.ok(status.textContent.includes("Simulación lista"),
        "el estado anuncia que la simulación terminó");
    assert.equal(status.dataset.tone, "ok", "el tono ok tiñe el anuncio");
    assert.equal(collect(okMount.document.nodes.get("pgResult"), "dd").length, 5,
        "el resultado expone router/ruta/modelo/esfuerzo/motivo");

    // Camino de fallo: el error se anuncia en la misma región (4.1.3).
    const errMount = mountPlayground(); // fetchWithTimeout lanza por defecto
    errMount.sandbox.runPlayground();
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    const errStatus = errMount.document.nodes.get("pgStatus");
    assert.ok(errStatus.textContent.includes("fallo:"), "el error se anuncia en la misma región");
    assert.equal(errStatus.dataset.tone, "err", "el tono err tiñe el anuncio");
});

test("sweep wave 5 (comparador): la tabla se anuncia con nombre y el meta es región de estado (#993)", () => {
    assert.ok(benchHtml().includes(`<div class="note" id="compareMeta" role="status" hidden></div>`),
        "comparador: compareMeta anuncia cambios con role=status");

    const { sandbox, document } = mountCompare();
    sandbox.renderCompareTable();
    const table = document.nodes.get("compareTable");
    assert.ok(String(table.attrs["aria-label"] || "").length > 0,
        "comparador: la tabla se anuncia con aria-label");
    sandbox.renderCompareTable();
    assert.ok(String(table.attrs["aria-label"] || "").length > 0,
        "comparador: el nombre sobrevive al re-render");
    assertRoleSweep(table, "comparador/wave5");
});

test("sweep wave 5 (contraste): los tonos del chip .status cumplen AA sobre fondo tintado (#993)", () => {
    function luminance(hex) {
        const value = hex.replace("#", "");
        const [r, g, b] = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) / 255)
            .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
    function ratio(fg, bg) {
        const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
        return (hi + 0.05) / (lo + 0.05);
    }
    // color-mix(in srgb, X 10%, transparent) compuesto sobre el fondo blanco del panel.
    function mixOverWhite(color) {
        const value = color.replace("#", "");
        const channels = [0, 2, 4].map((i) =>
            Math.round(0.1 * parseInt(value.slice(i, i + 2), 16) + 0.9 * 255));
        return "#" + channels.map((v) => v.toString(16).padStart(2, "0")).join("");
    }
    // Chip base: texto muted sobre fondo #f6f8fa (pgStatus sin tono).
    assert.ok(STYLES.includes("#59636e") && STYLES.includes("#f6f8fa"),
        "los tokens muted/#f6f8fa del chip siguen en la paleta");
    const chip = ratio("#59636e", "#f6f8fa");
    assert.ok(chip >= 4.5, `muted sobre chip #f6f8fa: ratio ${chip.toFixed(2)} < 4.5`);
    // Tonos del chip: texto sobre su propio fondo color-mix 10%. ok/warn usan
    // variantes más oscuras que los tokens globales (4.43/4.29 → AA).
    const chipTones = [["#17753a", "ok"], ["#8a5b00", "warn"], ["#cf222e", "err"]];
    for (const [hex, label] of chipTones) {
        assert.ok(STYLES.includes(hex), `el tono ${hex} (${label}) sigue en la paleta`);
        const value = ratio(hex, mixOverWhite(hex));
        assert.ok(value >= 4.5, `tono ${label} sobre fondo tintado: ratio ${value.toFixed(2)} < 4.5`);
    }
    // Los tokens puros siguen usándose en .sub[data-tone] sobre fondo blanco.
    for (const hex of ["#1a7f37", "#9a6700", "#cf222e"]) {
        const value = ratio(hex, "#ffffff");
        assert.ok(value >= 4.5, `token ${hex} sobre blanco: ratio ${value.toFixed(2)} < 4.5`);
    }
});

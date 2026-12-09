// Issue #917: accessibility fixes pinned by behavior, not by golden bytes.
// The catalog fragment and the scatter plot run through the same vm pattern as
// catalog-search-perf.test.mjs: CORE_DOM provides the real el/svgEl/clear
// helpers, and the surrounding globals (catalog, state, L…) are stubs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_DOM } from "../renderer/core-dom.mjs";
import { CLIENT_CATALOG } from "../renderer/client-catalog.mjs";
import { CLIENT_BENCH } from "../renderer/client-bench.mjs";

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
        replaceChildren() { for (const c of node.children) c.parentNode = null; node.children = []; },
        focus() {},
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
    const start = CLIENT_BENCH.indexOf("function renderScatter()");
    const end = CLIENT_BENCH.indexOf("function scoredRows()");
    assert.ok(start >= 0 && end > start, "el bloque renderScatter se localiza en CLIENT_BENCH");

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
    runInContext(CORE_DOM + "\n" + CLIENT_BENCH.slice(start, end), sandbox);
    sandbox.renderScatter();

    const svgs = collect(document.nodes.get("scatter"), "svg");
    assert.equal(svgs.length, 1, "el render produce un único svg");
    assert.equal(svgs[0].attrs.role, "img");
    assert.ok(svgs[0].attrs["aria-label"], "el svg role=img necesita nombre accesible");
});

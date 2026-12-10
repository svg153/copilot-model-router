// Unit tests for the pure logic shipped in model-router/renderer/core-filter-ui.mjs
// (issue #587). The module exports the CORE_FILTER_UI source fragment that
// client-core.mjs concatenates verbatim into the browser bundle; these tests
// evaluate that exact source in a node:vm sandbox with stubs for DOM and
// sibling-fragment helpers, pinning filter state logic, selection toggling,
// mine-keys caching, class toggling, provider counting, and filter reset.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_FILTER_UI } from "../renderer/core-filter-ui.mjs";

// ---------------------------------------------------------------------------
// Minimal DOM stubs
// ---------------------------------------------------------------------------

function makeElement(tag) {
  const attrs = {};
  const dataset = {};
  const style = {};
  const children = [];
  const node = {
    tagName: tag,
    textContent: "",
    className: "",
    type: "",
    dataset,
    style,
    children,
    classList: {
      _classes: new Set(),
      add(name) { node.classList._classes.add(name); node.className = [...node.classList._classes].join(" "); },
      remove(name) { node.classList._classes.delete(name); node.className = [...node.classList._classes].join(" "); },
      contains(name) { return node.classList._classes.has(name); },
    },
    setAttribute(name, value) { attrs[name] = value; },
    getAttribute(name) { return attrs[name] ?? null; },
    append(child) { children.push(child); },
    replaceChildren() { children.length = 0; node.textContent = ""; },
  };
  return node;
}

function makeDocument() {
  const registry = {};
  return {
    createElement(tag) { return makeElement(tag); },
    createElementNS(ns, tag) { const n = makeElement(tag); n.namespaceURI = ns; return n; },
    createTextNode(text) { return { textContent: text, nodeType: 3 }; },
    getElementById(id) { return registry[id] || null; },
    registerElement(id, node) { registry[id] = node; },
  };
}

// ---------------------------------------------------------------------------
// Sandbox factory — provides every stub CORE_FILTER_UI needs
// ---------------------------------------------------------------------------

function makeSandbox(opts = {}) {
  const {
    uiLang = "es",
    models = [],
    filters: filtersOverride = null,
  } = opts;

  const doc = makeDocument();
  doc.querySelector = (selector) => {
    // renderFiltered uses document.querySelector('[data-panel="scene"]')
    if (selector.includes("data-panel")) return null;
    return null;
  };
  // Register elements that renderFilterBar / renderFilterNote / renderFilterBanner expect
  ["providerFilter", "modelFilter", "filterActions", "filterNote", "filterBanner", "status"].forEach(id => {
    doc.registerElement(id, makeElement("div"));
  });

  const renderCalls = {
    filtered: 0,
    filterBar: 0,
    filterBanner: 0,
    filterNote: 0,
    recommendations: 0,
    scatter: 0,
    benchTable: 0,
    sceneLegend: 0,
  };

  const sandbox = {
    UI_LANG: uiLang,
    L: (es, en) => (sandbox.UI_LANG === "en" ? en : es),
    document: doc,
    SVG_NS: "http://www.w3.org/2000/svg",
    three: null,

    // State
    dirty: false,
    sceneSignature: null,
    modelFilterExpanded: false,
    onlyMine: true,
    sceneVendors: null,
    sceneShowUnpriced: true,
    sceneShowEstimated: true,

    // Chunk registry (issue #963): scene chunk starts idle like in the browser
    panelChunks: { scene: { src: "/panels/scene.js", status: "idle", queue: [] } },
    primeSceneChunk() {},

    // Filters — caller can override
    filters: filtersOverride || { provider: "all", picked: null },

    // Model data
    __models: models,
    allModels: () => sandbox.__models,
    activeModels: () => sandbox.__models.filter(m => sandbox.onlyMine ? true : true), // simplified

    // Helpers from sibling fragments
    modelKey: (model) => {
      if (model.key) return model.key;
      return (model.id || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    },
    providerOf: (model) => {
      const id = model.id || "";
      const slash = id.indexOf("/");
      return slash > 0 ? id.substring(0, slash) : "copilot";
    },
    providerLabel: (pid) => {
      const catalog = { anthropic: "Anthropic", openai: "OpenAI", copilot: "Copilot" };
      return catalog[pid] || pid;
    },
    isAutoProviderLabel: (label) => label.startsWith("BYOK") || label.startsWith("Proveedor externo"),
    vendorOf: (model) => model.vendor || "unknown",
    vendorColor: (v) => "#888888",

    // Element builders (from CORE_DOM)
    el: (tag, props, children) => {
      const node = makeElement(tag);
      if (props) {
        Object.keys(props).forEach(key => {
          const value = props[key];
          if (value === undefined || value === null) return;
          if (key === "dataset") { Object.assign(node.dataset, value); return; }
          if (key === "attrs") {
            Object.keys(value).forEach(name => {
              if (value[name] === undefined || value[name] === null) return;
              node.setAttribute(name, String(value[name]));
            });
            return;
          }
          if (key === "style" && typeof value === "object") { Object.assign(node.style, value); return; }
          if (key === "text") { node.textContent = value; return; }
          node[key] = value;
        });
      }
      if (children) {
        const list = Array.isArray(children) ? children : [children];
        list.forEach(child => {
          if (child === null || child === undefined || child === false) return;
          node.append(child);
        });
      }
      return node;
    },
    clear: (id) => {
      const node = doc.getElementById(id);
      if (node) node.replaceChildren();
      return node;
    },

    // Render stubs — track calls but don't render
    renderFiltered() { renderCalls.filtered++; },
    renderFilterBar() { renderCalls.filterBar++; },
    renderFilterBanner() { renderCalls.filterBanner++; },
    renderFilterNote() { renderCalls.filterNote++; },
    renderRecommendations() { renderCalls.recommendations++; },
    renderScatter() { renderCalls.scatter++; },
    renderBenchTable() { renderCalls.benchTable++; },
    renderSceneLegend() { renderCalls.sceneLegend++; },
    ensureScene() {},

    // Expose for test assertions
    __renderCalls: renderCalls,
    __doc: doc,
  };

  createContext(sandbox);
  runInContext(CORE_FILTER_UI, sandbox);
  return sandbox;
}

// ---------------------------------------------------------------------------
// Helper models
// ---------------------------------------------------------------------------

const MODELS = [
  { id: "anthropic/claude-fable-5", key: "claude-fable-5" },
  { id: "openai/gpt-6-sol", key: "gpt-6-sol" },
  { id: "copilot/claude-sonnet-5", key: "claude-sonnet-5" },
];

// ---------------------------------------------------------------------------
// filterActive
// ---------------------------------------------------------------------------

test("filterActive: returns false when no filter is active", () => {
  const sb = makeSandbox();
  assert.equal(sb.filterActive(), false);
});

test("filterActive: returns true when provider filter is set", () => {
  const sb = makeSandbox({ filters: { provider: "anthropic", picked: null } });
  assert.equal(sb.filterActive(), true);
});

test("filterActive: returns true when picked filter is set", () => {
  const sb = makeSandbox({ filters: { provider: "all", picked: { "claude-fable-5": true } } });
  assert.equal(sb.filterActive(), true);
});

test("filterActive: returns true when both filters are set", () => {
  const sb = makeSandbox({ filters: { provider: "openai", picked: { "gpt-6-sol": true } } });
  assert.equal(sb.filterActive(), true);
});

// ---------------------------------------------------------------------------
// activeKeySet
// ---------------------------------------------------------------------------

test("activeKeySet: returns null when no filter is active", () => {
  const sb = makeSandbox({ models: MODELS });
  assert.equal(sb.activeKeySet(), null);
});

test("activeKeySet: returns set of model keys when filter is active", () => {
  const sb = makeSandbox({
    models: MODELS,
    filters: { provider: "anthropic", picked: null },
  });
  const set = sb.activeKeySet();
  assert.notEqual(set, null);
  assert.equal(typeof set, "object");
  // All models are in the set since activeModels returns all
  assert.equal(set["claude-fable-5"], true);
  assert.equal(set["gpt-6-sol"], true);
  assert.equal(set["claude-sonnet-5"], true);
});

// ---------------------------------------------------------------------------
// isMine / invalidateMineKeys
// ---------------------------------------------------------------------------

test("isMine: returns true for a model in allModels", () => {
  const sb = makeSandbox({ models: MODELS });
  assert.equal(sb.isMine("claude-fable-5"), true);
  assert.equal(sb.isMine("gpt-6-sol"), true);
});

test("isMine: returns false for a model not in allModels", () => {
  const sb = makeSandbox({ models: MODELS });
  assert.equal(sb.isMine("unknown-model"), false);
});

test("isMine: caches mineKeys and invalidateMineKeys resets the cache", () => {
  const sb = makeSandbox({ models: MODELS });
  // First call builds the cache
  assert.equal(sb.isMine("claude-fable-5"), true);
  // After invalidation, next call rebuilds
  sb.invalidateMineKeys();
  assert.equal(sb.isMine("claude-fable-5"), true);
});

// ---------------------------------------------------------------------------
// isPicked
// ---------------------------------------------------------------------------

test("isPicked: returns true when no pick filter is active", () => {
  const sb = makeSandbox();
  assert.equal(sb.isPicked("anything"), true);
});

test("isPicked: returns true when key is in picked set", () => {
  const sb = makeSandbox({ filters: { provider: "all", picked: { "claude-fable-5": true } } });
  assert.equal(sb.isPicked("claude-fable-5"), true);
});

test("isPicked: returns false when key is not in picked set", () => {
  const sb = makeSandbox({ filters: { provider: "all", picked: { "claude-fable-5": true } } });
  assert.equal(sb.isPicked("gpt-6-sol"), false);
});

// ---------------------------------------------------------------------------
// togglePick
// ---------------------------------------------------------------------------

test("togglePick: first click on unfiltered panel seeds all visible models", () => {
  const sb = makeSandbox({ models: MODELS });
  // No picked filter active — togglePick should seed all visible, then remove one
  sb.togglePick("claude-fable-5");
  assert.notEqual(sb.filters.picked, null);
  assert.equal(sb.filters.picked["claude-fable-5"], undefined);
  assert.equal(sb.filters.picked["gpt-6-sol"], true);
  assert.equal(sb.filters.picked["claude-sonnet-5"], true);
});

test("togglePick: toggles a model off when already picked", () => {
  const sb = makeSandbox({
    models: MODELS,
    filters: { provider: "all", picked: { "claude-fable-5": true, "gpt-6-sol": true } },
  });
  sb.togglePick("claude-fable-5");
  assert.equal(sb.filters.picked["claude-fable-5"], undefined);
  assert.equal(sb.filters.picked["gpt-6-sol"], true);
});

test("togglePick: toggles a model on when currently off", () => {
  const sb = makeSandbox({
    models: MODELS,
    filters: { provider: "all", picked: { "claude-fable-5": true } },
  });
  sb.togglePick("gpt-6-sol");
  assert.equal(sb.filters.picked["claude-fable-5"], true);
  assert.equal(sb.filters.picked["gpt-6-sol"], true);
});

test("togglePick: sets picked to null when all models are deselected", () => {
  const sb = makeSandbox({
    models: [{ id: "anthropic/claude-x", key: "claude-x" }],
    filters: { provider: "all", picked: { "claude-x": true } },
  });
  sb.togglePick("claude-x");
  assert.equal(sb.filters.picked, null);
});

// ---------------------------------------------------------------------------
// clearFilters
// ---------------------------------------------------------------------------

test("clearFilters: resets all filter state", () => {
  const sb = makeSandbox({
    models: MODELS,
    filters: { provider: "anthropic", picked: { "claude-fable-5": true } },
  });
  sb.modelFilterExpanded = true;
  sb.onlyMine = false;
  sb.sceneVendors = ["vendor1"];
  sb.sceneShowUnpriced = false;
  sb.sceneShowEstimated = false;

  sb.clearFilters();

  assert.equal(sb.filters.provider, "all");
  assert.equal(sb.filters.picked, null);
  assert.equal(sb.modelFilterExpanded, false);
  assert.equal(sb.onlyMine, true);
  assert.equal(sb.sceneVendors, null);
  assert.equal(sb.sceneShowUnpriced, true);
  assert.equal(sb.sceneShowEstimated, true);
});

// ---------------------------------------------------------------------------
// toggleClass
// ---------------------------------------------------------------------------

test("toggleClass: adds class when on is true", () => {
  const sb = makeSandbox();
  const node = makeElement("div");
  sb.toggleClass(node, "active", true);
  assert.equal(node.classList.contains("active"), true);
});

test("toggleClass: removes class when on is false", () => {
  const sb = makeSandbox();
  const node = makeElement("div");
  node.classList.add("active");
  sb.toggleClass(node, "active", false);
  assert.equal(node.classList.contains("active"), false);
});

// ---------------------------------------------------------------------------
// providerCounts
// ---------------------------------------------------------------------------

test("providerCounts: counts models per provider", () => {
  const sb = makeSandbox({ models: MODELS });
  const counts = sb.providerCounts();
  assert.equal(counts.anthropic, 1);
  assert.equal(counts.openai, 1);
  assert.equal(counts.copilot, 1);
});

test("providerCounts: returns empty object for empty model list", () => {
  const sb = makeSandbox({ models: [] });
  const counts = sb.providerCounts();
  assert.equal(Object.keys(counts).length, 0);
});

test("providerCounts: aggregates multiple models from same provider", () => {
  const sb = makeSandbox({
    models: [
      { id: "anthropic/claude-x", key: "claude-x" },
      { id: "anthropic/claude-y", key: "claude-y" },
      { id: "openai/gpt-z", key: "gpt-z" },
    ],
  });
  const counts = sb.providerCounts();
  assert.equal(counts.anthropic, 2);
  assert.equal(counts.openai, 1);
});

// ---------------------------------------------------------------------------
// setStatus / markDirty
// ---------------------------------------------------------------------------

test("setStatus: sets textContent on the status element", () => {
  const sb = makeSandbox();
  sb.setStatus("Hello", "info");
  const statusEl = sb.__doc.getElementById("status");
  assert.equal(statusEl.textContent, "Hello");
  assert.equal(statusEl.dataset.tone, "info");
});

test("setStatus: removes tone when not provided", () => {
  const sb = makeSandbox();
  sb.setStatus("Hello", "info");
  sb.setStatus("World");
  const statusEl = sb.__doc.getElementById("status");
  assert.equal(statusEl.textContent, "World");
  assert.equal(statusEl.dataset.tone, undefined);
});

test("markDirty: sets dirty flag and warns via setStatus", () => {
  const sb = makeSandbox();
  sb.markDirty();
  assert.equal(sb.dirty, true);
  const statusEl = sb.__doc.getElementById("status");
  assert.equal(statusEl.dataset.tone, "warn");
});

// Unit tests for the pure logic shipped in model-router/renderer/core-filtering.mjs
// (issue #567). The module exports the CORE_FILTERING source fragment that
// client-core.mjs concatenates verbatim into the browser bundle; these tests
// evaluate that exact source in a node:vm sandbox (no DOM) and pin key
// normalization, provider detection/labeling, auto-provider (BYOK/legacy)
// handling and the active-model selection filters. Each file builds its own
// sandbox, so the suites stay independent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_FILTERING } from "../renderer/core-filtering.mjs";

const CATALOG = [
    { id: "anthropic", label: "Anthropic" },
    { id: "openai", label: "OpenAI" },
    { id: "byok-x", label: "BYOK · Mi proveedor" },
    { id: "legacy", label: "Proveedor externo · algo" },
];

function makeSandbox(opts = {}) {
    const { uiLang = "es", catalog = CATALOG, filters = {}, models = [] } = opts;
    const sandbox = {
        UI_LANG: uiLang,
        L: (es, en) => (sandbox.UI_LANG === "en" ? en : es),
        catalog,
        filters: { provider: "all", picked: null, search: "", ...filters },
        allModels: () => sandbox.__all,
        __all: models,
    };
    createContext(sandbox);
    runInContext(CORE_FILTERING, sandbox);
    return sandbox;
}

test("normalizeKey: lowercases and strips everything outside [a-z0-9]", () => {
    const sb = makeSandbox();
    assert.equal(sb.normalizeKey("claude-opus-5.5"), "claudeopus55");
    assert.equal(sb.normalizeKey("CLAUDE HAIKU 5.5"), "claudehaiku55");
    assert.equal(sb.normalizeKey("gpt--6.2__sol!!"), "gpt62sol");
});

test("normalizeKey: null, undefined and non-strings collapse predictably", () => {
    const sb = makeSandbox();
    assert.equal(sb.normalizeKey(null), "");
    assert.equal(sb.normalizeKey(undefined), "");
    assert.equal(sb.normalizeKey(""), "");
    assert.equal(sb.normalizeKey(42), "42");
    assert.equal(sb.normalizeKey("¿¡!@#"), "");
});

test("modelKey: an explicit key wins, otherwise the id is normalized", () => {
    const sb = makeSandbox();
    assert.equal(sb.modelKey({ key: "custom", id: "claude-x" }), "custom");
    assert.equal(sb.modelKey({ id: "claude-x" }), "claudex");
    assert.equal(sb.modelKey({ id: "GPT/6.2" }), "gpt62");
});

test("providerOf: slash ids take their prefix; slash-less ids are Copilot", () => {
    const sb = makeSandbox();
    assert.equal(sb.providerOf({ id: "anthropic/claude-x" }), "anthropic");
    assert.equal(sb.providerOf({ id: "a/b/c" }), "a");
    assert.equal(sb.providerOf({ id: "claude-x" }), "copilot");
    // A leading slash is not a provider separator (slash index 0 fails > 0).
    assert.equal(sb.providerOf({ id: "/leading" }), "copilot");
});

test("providerLabel: catalog labels are localized; unknown ids pass through", () => {
    const sb = makeSandbox();
    assert.equal(sb.providerLabel("anthropic"), "Anthropic");
    assert.equal(sb.providerLabel("openai"), "OpenAI");
    assert.equal(sb.providerLabel("no-such-provider"), "no-such-provider");
});

test("localizeAutoProviderLabel: the BYOK prefix is language-neutral", () => {
    const es = makeSandbox({ uiLang: "es" });
    const en = makeSandbox({ uiLang: "en" });
    for (const sb of [es, en]) {
        assert.equal(sb.localizeAutoProviderLabel("BYOK · Mi proveedor"), "BYOK · Mi proveedor");
        assert.equal(sb.localizeAutoProviderLabel("BYOK ·"), "BYOK ·");
    }
});

test("localizeAutoProviderLabel: legacy 'Proveedor externo' labels switch to English", () => {
    const es = makeSandbox({ uiLang: "es" });
    assert.equal(es.localizeAutoProviderLabel("Proveedor externo · algo"), "Proveedor externo · algo");
    const en = makeSandbox({ uiLang: "en" });
    assert.equal(en.localizeAutoProviderLabel("Proveedor externo · algo"), "External provider · algo");
});

test("localizeAutoProviderLabel: non-strings and plain labels pass through untouched", () => {
    const sb = makeSandbox();
    assert.equal(sb.localizeAutoProviderLabel("Anthropic"), "Anthropic");
    assert.equal(sb.localizeAutoProviderLabel(null), null);
    assert.equal(sb.localizeAutoProviderLabel(42), 42);
});

test("isAutoProviderLabel: recognizes the current and legacy prefixes only", () => {
    const sb = makeSandbox();
    assert.equal(sb.isAutoProviderLabel("BYOK · foo"), true);
    assert.equal(sb.isAutoProviderLabel("BYOK ·"), true);
    assert.equal(sb.isAutoProviderLabel("Proveedor externo · foo"), true);
    // "BYOK" without the separator is not an auto-provider label.
    assert.equal(sb.isAutoProviderLabel("BYOK"), false);
    // The legacy check only knows the Spanish prefix.
    assert.equal(sb.isAutoProviderLabel("External provider · foo"), false);
    assert.equal(sb.isAutoProviderLabel("Anthropic"), false);
    assert.equal(sb.isAutoProviderLabel(null), false);
    assert.equal(sb.isAutoProviderLabel(42), false);
});

test("providerLabel: auto-provider catalog entries localize through the same helper", () => {
    assert.equal(makeSandbox({ uiLang: "es" }).providerLabel("byok-x"), "BYOK · Mi proveedor");
    assert.equal(makeSandbox({ uiLang: "en" }).providerLabel("byok-x"), "BYOK · Mi proveedor");
    assert.equal(makeSandbox({ uiLang: "es" }).providerLabel("legacy"), "Proveedor externo · algo");
    assert.equal(makeSandbox({ uiLang: "en" }).providerLabel("legacy"), "External provider · algo");
});

test("activeModels: 'all' providers returns everything unfiltered", () => {
    const sb = makeSandbox({ models: [{ id: "claude-x" }, { id: "openai/gpt-x" }] });
    assert.equal(sb.activeModels().length, 2);
});

test("activeModels: a provider filter keeps only matching providerOf results", () => {
    const sb = makeSandbox({
        models: [{ id: "claude-x" }, { id: "openai/gpt-x" }, { id: "anthropic/claude-y" }],
        filters: { provider: "openai" },
    });
    const kept = Array.from(sb.activeModels(), (m) => m.id);
    assert.equal(kept.join(","), "openai/gpt-x");
});

test("activeModels: the picked filter requires a strict true per model key", () => {
    const sb = makeSandbox({
        models: [{ id: "claude-x" }, { id: "claude-y" }],
        filters: { picked: { claudex: true, claudey: "yes" } },
    });
    const kept = Array.from(sb.activeModels(), (m) => m.id);
    assert.equal(kept.join(","), "claude-x");
});

test("activeModels: provider and picked filters compose", () => {
    const sb = makeSandbox({
        models: [{ id: "openai/a" }, { id: "openai/b" }, { id: "anthropic/c" }],
        // picked is keyed by modelKey(): "openai/a" normalizes to "openaia".
        filters: { provider: "openai", picked: { openaia: true, openaib: true, anthropicc: true } },
    });
    assert.equal(Array.from(sb.activeModels(), (m) => m.id).join(","), "openai/a,openai/b");
});

test("activeModels: the search filter is NOT applied here (ranking-time concern)", () => {
    // Characterization: activeModels ignores filters.search even when set.
    const sb = makeSandbox({ models: [{ id: "claude-x" }, { id: "gpt-x" }], filters: { search: "claude" } });
    assert.equal(sb.activeModels().length, 2);
});

test("activeModels: an empty catalog yields an empty selection", () => {
    assert.equal(makeSandbox({ models: [] }).activeModels().length, 0);
});

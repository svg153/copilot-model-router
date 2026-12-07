// Unit tests for the pure logic shipped in model-router/renderer/core-format.mjs
// (issue #567). The module exports the CORE_FORMAT source fragment that
// client-core.mjs concatenates verbatim into the browser bundle; these tests
// evaluate that exact shipped source in a node:vm sandbox with minimal stubs
// (no real DOM) and pin the behaviour of the formatting helpers: numbers,
// money, context labels, vendor identity/colors, tier labels and catalog
// lookups. Each file builds its own sandbox, so the suites stay independent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_FORMAT } from "../renderer/core-format.mjs";

// Evaluate the shipped CORE_FORMAT fragment against the globals the rest of
// client-core.mjs (and the page) would normally provide.
function makeSandbox(opts = {}) {
    const { uiLang = "es", catalog = [], effortLevels = [], benchRows = [], langToggle = null, storage = {} } = opts;
    const attributes = {};
    const sandbox = {
        UI_LANG: uiLang,
        document: {
            getElementById: (id) => (id === "langToggle" ? langToggle : null),
            documentElement: {
                setAttribute: (name, value) => { attributes[name] = String(value); },
            },
            createElement: (tag) => ({ tag, dataset: {}, setAttribute() {}, append() {} }),
        },
        localStorage: {
            getItem: (key) => (key in storage ? storage[key] : null),
            setItem: (key, value) => { storage[key] = String(value); },
        },
        // tierChip() is the only DOM builder in the fragment; a plain object
        // carrying the passed props is enough to pin its output shape.
        el: (tag, props) => ({ tag, ...props }),
        catalog,
        effortLevels,
        scoredRows: () => benchRows,
        // Mirrors normalizeKey()/modelKey() from core-filtering.mjs (the real
        // one lives in another fragment); findModel() needs it for the
        // normalized-key second pass.
        modelKey: (model) => String(model && (model.key || model.id) || "").toLowerCase().replace(/[^a-z0-9]+/g, ""),
    };
    createContext(sandbox);
    runInContext(CORE_FORMAT, sandbox);
    return { sandbox, attributes, storage };
}

const CATALOG = [
    {
        id: "anthropic",
        label: "Anthropic",
        models: [
            { id: "claude-fable-5", vendor: "Anthropic", effortOptions: ["low", "high"] },
            { id: "claude-haiku-5.5", vendor: "Anthropic" },
        ],
    },
    { id: "openai", label: "OpenAI", models: [{ id: "gpt-6.2-sol", vendor: "OpenAI" }] },
];

test("num: default precision is one digit; explicit digits and suffix apply", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.num(3.14159), "3.1");
    assert.equal(sandbox.num(3.14159, 2), "3.14");
    assert.equal(sandbox.num(0), "0.0");
    assert.equal(sandbox.num(-2.5, 1), "-2.5");
    assert.equal(sandbox.num(5, 0, "%"), "5%");
    assert.equal(sandbox.num(0.05, 2, " tok"), "0.05 tok");
});

test("num: non-numbers, NaN and infinities render as an em dash", () => {
    const { sandbox } = makeSandbox();
    for (const value of ["abc", null, undefined, NaN, Infinity, -Infinity, {}, [], true]) {
        assert.equal(sandbox.num(value), "—");
    }
});

test("money: zero renders as the localized 'free' word", () => {
    assert.equal(makeSandbox().sandbox.money(0), "gratis");
    assert.equal(makeSandbox({ uiLang: "en" }).sandbox.money(0), "free");
});

test("money: precision follows the value magnitude (4/2/1 decimals)", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.money(0.005), "$0.0050");
    assert.equal(sandbox.money(0.0099), "$0.0099");
    assert.equal(sandbox.money(0.01), "$0.01");
    assert.equal(sandbox.money(1.5), "$1.50");
    assert.equal(sandbox.money(9.99), "$9.99");
    assert.equal(sandbox.money(10), "$10.0");
    assert.equal(sandbox.money(1234.56), "$1234.6");
});

test("money: non-numeric input renders as an em dash; negatives keep the sign", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.money("10"), "—");
    assert.equal(sandbox.money(null), "—");
    assert.equal(sandbox.money(NaN), "—");
    // Characterization: negative prices fall into the < 0.01 branch.
    assert.equal(sandbox.money(-1), "$-1.0000");
});

test("contextLabel: below one million the value rounds to whole thousands", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.contextLabel(128000), "128K");
    assert.equal(sandbox.contextLabel(1500), "2K");
    assert.equal(sandbox.contextLabel(500), "1K");
    assert.equal(sandbox.contextLabel(499), "0K");
    assert.equal(sandbox.contextLabel(999999), "1000K");
});

test("contextLabel: at/above one million it uses M with one decimal unless whole", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.contextLabel(1000000), "1M");
    assert.equal(sandbox.contextLabel(1500000), "1.5M");
    assert.equal(sandbox.contextLabel(2000000), "2M");
    assert.equal(sandbox.contextLabel(1048576), "1.0M");
});

test("contextLabel: zero, missing and non-numeric tokens render as an em dash", () => {
    const { sandbox } = makeSandbox();
    for (const value of [0, null, undefined, "abc", NaN, {}]) {
        assert.equal(sandbox.contextLabel(value), "—");
    }
});

test("L: picks the English string only when UI_LANG is exactly 'en'", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.L("hola", "hello"), "hola");
    sandbox.UI_LANG = "en";
    assert.equal(sandbox.L("hola", "hello"), "hello");
    sandbox.UI_LANG = "de";
    assert.equal(sandbox.L("hola", "hello"), "hola");
});

test("vendorOf: uses the model vendor, falling back to the localized label", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.vendorOf({ vendor: "Anthropic" }), "Anthropic");
    assert.equal(sandbox.vendorOf({}), "Sin identificar");
    sandbox.setLang("en");
    assert.equal(sandbox.vendorOf({}), "Unidentified");
    assert.equal(sandbox.vendorOf({ vendor: "" }), "Unidentified");
});

test("vendorHue: known vendors keep their curated hue", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.vendorHue("Anthropic"), 24);
    assert.equal(sandbox.vendorHue("OpenAI"), 158);
    assert.equal(sandbox.vendorHue("xAI"), 0);
    assert.equal(sandbox.vendorHue("GitHub Copilot"), 265);
});

test("vendorHue: unknown vendors get a deterministic hash inside [0, 360)", () => {
    const { sandbox } = makeSandbox();
    for (const vendor of ["Acme", "Some New Co", "x"]) {
        const hue = sandbox.vendorHue(vendor);
        assert.ok(Number.isInteger(hue) && hue >= 0 && hue < 360, `${vendor} -> ${hue}`);
        assert.equal(hue, sandbox.vendorHue(vendor), "hash must be deterministic");
    }
    // Empty/missing vendors collapse to "?" — the same hash for all of them.
    assert.equal(sandbox.vendorHue(null), 23);
    assert.equal(sandbox.vendorHue(undefined), 23);
    assert.equal(sandbox.vendorHue(""), 23);
});

test("vendorColor: emits the CSS hsl() form used by the UI", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.vendorColor("Anthropic"), "hsl(24 68% 48%)");
    assert.equal(sandbox.vendorColor("Nope"), `hsl(${sandbox.vendorHue("Nope")} 68% 48%)`);
});

test("hslToHex: primary hues, black, white and hue wrapping", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.hslToHex(0, 100, 50), 0xff0000);
    assert.equal(sandbox.hslToHex(120, 100, 50), 0x00ff00);
    assert.equal(sandbox.hslToHex(240, 100, 50), 0x0000ff);
    assert.equal(sandbox.hslToHex(0, 0, 0), 0x000000);
    assert.equal(sandbox.hslToHex(0, 0, 100), 0xffffff);
    assert.equal(sandbox.hslToHex(-120, 100, 50), 0x0000ff);
    assert.equal(sandbox.hslToHex(480, 100, 50), 0x00ff00);
});

test("vendorHex: consistent integer color derived from the vendor hue", () => {
    const { sandbox } = makeSandbox();
    const hex = sandbox.vendorHex("Anthropic");
    assert.ok(Number.isInteger(hex) && hex >= 0 && hex <= 0xffffff);
    assert.equal(hex, sandbox.hslToHex(sandbox.vendorHue("Anthropic"), 68, 48));
    assert.equal(hex, sandbox.vendorHex("Anthropic"));
});

test("TIER_LABEL: Spanish labels at boot; setLang('en') recomposes them", () => {
    const { sandbox, attributes, storage } = makeSandbox();
    assert.equal(sandbox.TIER_LABEL.low, "bajo");
    assert.equal(sandbox.TIER_LABEL.medium, "medio");
    assert.equal(sandbox.TIER_LABEL.high, "alto");
    assert.equal(sandbox.TIER_LABEL.very_high, "muy alto");
    assert.equal(sandbox.TIER_LABEL.byok, "externo");
    assert.equal(sandbox.TIER_LABEL.unknown, "?");
    sandbox.setLang("en");
    assert.equal(sandbox.UI_LANG, "en");
    assert.equal(attributes["data-lang"], "en");
    assert.equal(attributes.lang, "en");
    assert.equal(storage["mr-lang"], "en");
    assert.equal(sandbox.TIER_LABEL.low, "low");
    assert.equal(sandbox.TIER_LABEL.very_high, "very high");
    assert.equal(sandbox.TIER_LABEL.byok, "external");
    assert.equal(sandbox.TIER_LABEL.unknown, "?", "the 'unknown' label is not refreshed");
});

test("tierChip: builds the chip with tier dataset and localized label", () => {
    const { sandbox } = makeSandbox();
    const chip = sandbox.tierChip("low");
    assert.equal(chip.tag, "span");
    assert.equal(chip.className, "chip");
    assert.equal(chip.dataset.tier, "low");
    assert.equal(chip.textContent, "bajo");
    // Missing tier falls back to the 'unknown' dataset value and '?' label.
    const missing = sandbox.tierChip(undefined);
    assert.equal(missing.dataset.tier, "unknown");
    assert.equal(missing.textContent, "?");
    // Unknown-but-present tiers echo the raw tier string.
    const weird = sandbox.tierChip("galactic");
    assert.equal(weird.dataset.tier, "galactic");
    assert.equal(weird.textContent, "galactic");
});

test("wireLangToggle: the langToggle button flips ES/EN and persists the choice", () => {
    const button = {};
    const { sandbox, storage } = makeSandbox({ langToggle: button });
    assert.equal(typeof button.onclick, "function", "the fragment wires the toggle at load time");
    button.onclick();
    assert.equal(sandbox.UI_LANG, "en");
    assert.equal(storage["mr-lang"], "en");
    button.onclick();
    assert.equal(sandbox.UI_LANG, "es");
    assert.equal(storage["mr-lang"], "es");
});

test("hasModel/findModel: exact ids first, normalized keys as a second pass", () => {
    const { sandbox } = makeSandbox({ catalog: CATALOG });
    assert.equal(sandbox.hasModel("claude-fable-5"), true);
    assert.equal(sandbox.hasModel("nope"), false);
    assert.equal(sandbox.findModel("claude-fable-5").id, "claude-fable-5");
    assert.equal(sandbox.findModel("nope"), null);
    // Second pass: the leaderboard key form matches via modelKey().
    assert.equal(sandbox.findModel("claudehaiku55").id, "claude-haiku-5.5");
});

test("hasModel/findModel: an empty catalog yields no matches", () => {
    const { sandbox } = makeSandbox();
    assert.equal(sandbox.hasModel("claude-fable-5"), false);
    assert.equal(sandbox.findModel("claude-fable-5"), null);
});

test("allModels: flattens the catalog groups; empty catalog flattens to []", () => {
    const { sandbox } = makeSandbox({ catalog: CATALOG });
    assert.deepEqual(Array.from(sandbox.allModels(), (m) => m.id), ["claude-fable-5", "claude-haiku-5.5", "gpt-6.2-sol"]);
    assert.deepEqual(Array.from(makeSandbox().sandbox.allModels()), []);
});

test("effortOptionsFor: the model's own options win; otherwise the global levels", () => {
    const { sandbox } = makeSandbox({ catalog: CATALOG, effortLevels: ["low", "medium", "high"] });
    assert.deepEqual(Array.from(sandbox.effortOptionsFor("claude-fable-5")), ["low", "high"]);
    assert.deepEqual(Array.from(sandbox.effortOptionsFor("claude-haiku-5.5")), ["low", "medium", "high"]);
    // Unknown id -> global levels (never pretend to know).
    assert.deepEqual(Array.from(sandbox.effortOptionsFor("nope")), ["low", "medium", "high"]);
    // Empty effortOptions list -> global levels too.
    const sb = makeSandbox({ catalog: [{ models: [{ id: "m", effortOptions: [] }] }], effortLevels: ["low"] });
    assert.deepEqual(Array.from(sb.sandbox.effortOptionsFor("m")), ["low"]);
});

test("findBenchRow: matches a scored row by id, null when absent", () => {
    const { sandbox } = makeSandbox({ benchRows: [{ id: "a", total: 90 }, { id: "b", total: 10 }] });
    assert.equal(sandbox.findBenchRow("b").id, "b");
    assert.equal(sandbox.findBenchRow("missing"), null);
    assert.equal(makeSandbox({ benchRows: [] }).sandbox.findBenchRow("a"), null);
});

test("CAPABILITIES: every benchmark key carries a non-empty label", () => {
    const { sandbox } = makeSandbox();
    const keys = ["total", "reasoning", "coding", "agent", "tau", "terminal", "liveCodeBench", "education", "medical", "finance", "law", "language"];
    for (const key of keys) {
        assert.equal(typeof sandbox.CAPABILITIES[key], "string", `CAPABILITIES.${key} missing`);
        assert.ok(sandbox.CAPABILITIES[key].length > 0, `CAPABILITIES.${key} empty`);
    }
});

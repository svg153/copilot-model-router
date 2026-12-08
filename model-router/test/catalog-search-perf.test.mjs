// Issue #769: perf of the catalog tab on large live catalogs. Two shipped
// fragments are pinned here by running the exact embedded source (same
// slicing/vm pattern the #667 tab-keyboard tests use):
//   1. the debounced #catalogSearch input handler in CLIENT_ACTIONS — N
//      keystrokes must collapse into a single renderCatalog() call once the
//      debounce window elapses;
//   2. the memoized allModels() flatten in CORE_FORMAT — repeated calls must
//      hit the memo (identical array reference) and invalidate only when the
//      catalog array is replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CLIENT_ACTIONS } from "../renderer/client-actions.mjs";
import { CORE_FORMAT } from "../renderer/core-format.mjs";

// ---------------------------------------------------------------------------
// 1. Debounced catalog search handler
// ---------------------------------------------------------------------------

const BLOCK_END = CLIENT_ACTIONS.indexOf("// Issue #769: end #769 block");
const BLOCK_START = CLIENT_ACTIONS.indexOf("// Issue #769:");

function mountSearchBlock() {
    assert.ok(BLOCK_START >= 0, "the #769 debounce block must be present in CLIENT_ACTIONS");
    assert.ok(BLOCK_END > BLOCK_START, "the #769 debounce block must be terminated");
    const source = CLIENT_ACTIONS.slice(BLOCK_START, BLOCK_END);

    const listeners = {};
    const timers = new Map();
    let nextTimerId = 1;
    const renders = [];
    const filters = { search: "" };

    const sandbox = {
        filters,
        renderCatalog: () => { renders.push(filters.search); },
        // Fake timers: deterministic and instant, no real waiting in the test.
        setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
        clearTimeout: (id) => { timers.delete(id); },
        document: {
            getElementById: (id) => {
                assert.equal(id, "catalogSearch", "the block only wires the #catalogSearch node");
                return { addEventListener: (type, fn) => { listeners[type] = fn; } };
            },
        },
    };
    createContext(sandbox);
    runInContext(source, sandbox);
    assert.equal(typeof listeners.input, "function", "the block registers an input listener");

    function type(value) {
        listeners.input({ target: { value } });
    }
    function flush() {
        assert.equal(timers.size, 1, "exactly one pending timer must exist after typing");
        const [id, timer] = [...timers.entries()][0];
        timers.delete(id);
        timer.fn();
        return timer.ms;
    }
    return { type, flush, renders, filters, timers };
}

test("N keystrokes collapse into a single renderCatalog after the debounce window", () => {
    const { type, flush, renders, filters } = mountSearchBlock();
    for (let i = 0; i < 12; i++) type(`claude ${i}`);
    assert.equal(renders.length, 0, "no render may happen while the keystrokes are within the debounce window");
    const ms = flush();
    assert.ok(ms >= 100 && ms <= 300, `debounce window should be ~150 ms, got ${ms}`);
    assert.equal(renders.length, 1, "12 keystrokes must produce exactly one render");
    assert.equal(renders[0], "claude 11", "the render must use the last typed value");
    assert.equal(filters.search, "claude 11");
});

test("each keystroke replaces the pending timer so only the latest value renders", () => {
    const { type, flush, renders, timers } = mountSearchBlock();
    type("first");
    type("second");
    type("third");
    assert.equal(timers.size, 1, "the previous timer must be cleared on every keystroke");
    flush();
    assert.deepEqual(renders, ["third"]);
});

test("a quiet period allows a fresh debounce cycle", () => {
    const { type, flush, renders } = mountSearchBlock();
    type("alpha");
    flush();
    type("beta");
    flush();
    assert.deepEqual(renders, ["alpha", "beta"], "after the first flush a new timer arms and renders again");
});

test("the handler trims the input value before filtering", () => {
    const { type, flush, renders } = mountSearchBlock();
    type("  gpt-6.2-sol  ");
    flush();
    assert.deepEqual(renders, ["gpt-6.2-sol"]);
});

// ---------------------------------------------------------------------------
// 2. Memoized allModels()
// ---------------------------------------------------------------------------

// Mirrors the sandbox from core-format.test.mjs: the CORE_FORMAT fragment runs
// against the globals client-core.mjs would normally provide.
function makeFormatSandbox(catalog) {
    const attributes = {};
    const sandbox = {
        UI_LANG: "es",
        document: {
            getElementById: () => null,
            documentElement: { setAttribute: (name, value) => { attributes[name] = String(value); } },
            createElement: (tag) => ({ tag, dataset: {}, setAttribute() {}, append() {} }),
        },
        localStorage: { getItem: () => null, setItem() {} },
        el: (tag, props) => ({ tag, ...props }),
        catalog,
        effortLevels: [],
        scoredRows: () => [],
        modelKey: (model) => String(model && (model.key || model.id) || "").toLowerCase().replace(/[^a-z0-9]+/g, ""),
    };
    createContext(sandbox);
    runInContext(CORE_FORMAT, sandbox);
    return sandbox;
}

const CATALOG_A = [
    { id: "anthropic", label: "Anthropic", models: [{ id: "claude-fable-5" }, { id: "claude-haiku-5.5" }] },
    { id: "openai", label: "OpenAI", models: [{ id: "gpt-6.2-sol" }] },
];
const CATALOG_B = [
    { id: "anthropic", label: "Anthropic", models: [{ id: "claude-fable-5" }] },
];

test("allModels memoizes the flatten: repeated calls hit the same array", () => {
    const sandbox = makeFormatSandbox(CATALOG_A);
    const first = sandbox.allModels();
    const second = sandbox.allModels();
    assert.equal(first, second, "repeated allModels() calls must return the memoized array, not a fresh flatten");
    // Array.from: the flatten lives in the vm realm, whose Array.prototype
    // differs from the host one assert.deepEqual (strict) compares.
    assert.deepEqual(Array.from(first, (m) => m.id), ["claude-fable-5", "claude-haiku-5.5", "gpt-6.2-sol"]);
});

test("allModels invalidates when the catalog array is replaced", () => {
    const sandbox = makeFormatSandbox(CATALOG_A);
    const before = sandbox.allModels();
    sandbox.catalog = CATALOG_B; // refreshCatalog()/SSE replace the array wholesale
    const after = sandbox.allModels();
    assert.notEqual(before, after, "a replaced catalog must invalidate the memo");
    assert.deepEqual(Array.from(after, (m) => m.id), ["claude-fable-5"]);
    assert.equal(sandbox.allModels(), sandbox.allModels(), "the new flatten must itself be memoized");
});

test("allModels memoizes an empty catalog without re-flattening", () => {
    const sandbox = makeFormatSandbox([]);
    const first = sandbox.allModels();
    assert.equal(first.length, 0);
    assert.equal(sandbox.allModels(), first, "an empty flatten is a valid memo hit");
});

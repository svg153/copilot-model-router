// Issue #771: global keyboard shortcuts on the canvas. Ctrl+S saves the
// routing, "/" opens the Catalog tab and focuses the model search, and
// Alt+1..N switches tabs. Issue #790 added Ctrl/Cmd+Enter: it opens the
// apply-preview flow (#772/#780) for the active router — preview + explicit
// confirmation, never a direct apply. None of them may fire while the focus is
// in a text field (input/textarea/contenteditable) or while a modal is open,
// so the existing tablist/modal handlers keep winning. These tests pin both
// halves: the sliced keyboard block executed in a node:vm sandbox with toy DOM
// nodes (same slicing pattern the #667 tablist tests use) and the guide-tab
// documentation of the shortcuts in ES/EN.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { guideHtml } from "../renderer/body-strings.mjs";
import { CLIENT_ACTIONS } from "../renderer/client-actions.mjs";
import { renderHtml } from "../renderer/index.mjs";
import { FIXTURE } from "./fixtures/renderer-state.mjs";

const TAB_NAMES = ["routing", "routers", "catalog", "bench", "scene", "guide"];

const BLOCK_START = CLIENT_ACTIONS.indexOf("// Issue #771: global keyboard shortcuts — begin #771 block");
const BLOCK_END = CLIENT_ACTIONS.indexOf("// Issue #771: end #771 block");

function mountShortcutsBlock({ modalOpen = false, activeRouter = null, routers = [], statusMessages = [] } = {}) {
    assert.ok(BLOCK_START >= 0, "the #771 shortcut block must be present in CLIENT_ACTIONS");
    assert.ok(BLOCK_END > BLOCK_START, "the #771 shortcut block must be terminated");
    const source = CLIENT_ACTIONS.slice(BLOCK_START, BLOCK_END);

    const buttons = TAB_NAMES.map((name) => ({ dataset: { tab: name } }));
    const searchInput = { focused: false, focus() { this.focused = true; } };
    const listeners = {};
    const document = {
        addEventListener(type, fn) { listeners[type] = fn; },
        getElementById(id) {
            assert.equal(id, "catalogSearch", "the block only reads the #catalogSearch node");
            return searchInput;
        },
        querySelector(selector) {
            assert.equal(selector, ".fb-backdrop", "the modal guard only probes .fb-backdrop");
            return modalOpen ? { className: "fb-backdrop" } : null;
        },
        querySelectorAll(selector) {
            assert.equal(selector, "#tabs button");
            return buttons;
        },
    };

    const activated = [];
    const saved = [];
    const applied = [];
    const sandbox = {
        document,
        activateTab: (name) => activated.push(name),
        applyRouting: () => saved.push(true),
        // Issue #790 collaborators: applyRouterShortcutTarget reads the
        // active-router name and the routers list; handleGlobalShortcut runs
        // doApplyRouter (preview + confirm) or setRoutersStatus when empty.
        activeRouterName: () => activeRouter,
        routers,
        doApplyRouter: (name) => applied.push(name),
        setRoutersStatus: (text, tone) => statusMessages.push({ text, tone }),
        L: (es) => es,
    };
    createContext(sandbox);
    runInContext(source, sandbox);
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
    return { activated, saved, applied, statusMessages, searchInput, press };
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

test("Ctrl+S (and Cmd+S) run the save action and prevent the browser default", () => {
    const a = mountShortcutsBlock();
    assert.equal(a.press({ key: "s", ctrlKey: true }), true);
    assert.deepEqual(a.saved, [true]);
    assert.deepEqual(a.activated, []);
    const b = mountShortcutsBlock();
    assert.equal(b.press({ key: "S", metaKey: true }), true);
    assert.deepEqual(b.saved, [true], "meta+S saves too (macOS keyboards)");
});

test("plain Ctrl+S without a modifier combo does nothing else", () => {
    const { press, activated, searchInput } = mountShortcutsBlock();
    press({ key: "s", ctrlKey: true });
    assert.deepEqual(activated, []);
    assert.equal(searchInput.focused, false);
});

test('"/" opens the catalog tab and focuses the search input', () => {
    const { press, activated, searchInput, saved } = mountShortcutsBlock();
    assert.equal(press({ key: "/" }), true);
    assert.deepEqual(activated, ["catalog"]);
    assert.equal(searchInput.focused, true);
    assert.deepEqual(saved, [], "focusing search never saves");
});

test("Alt+1..6 activate the matching tab in bar order", () => {
    const { press, activated } = mountShortcutsBlock();
    for (let i = 0; i < TAB_NAMES.length; i++) {
        assert.equal(press({ key: String(i + 1), code: `Digit${i + 1}`, altKey: true }), true, `Alt+${i + 1} prevents default`);
    }
    assert.deepEqual(activated, TAB_NAMES);
});

test("Alt+digits fall back to event.key when event.code is absent", () => {
    const { press, activated } = mountShortcutsBlock();
    press({ key: "3", altKey: true });
    assert.deepEqual(activated, ["catalog"]);
});

test("Alt+0, Alt+7 and beyond are ignored without preventDefault", () => {
    const { press, activated } = mountShortcutsBlock();
    assert.equal(press({ key: "0", code: "Digit0", altKey: true }), false);
    assert.equal(press({ key: "7", code: "Digit7", altKey: true }), false);
    assert.deepEqual(activated, []);
});

// ---------------------------------------------------------------------------
// Issue #790: Ctrl/Cmd+Enter opens the apply-preview flow, never applies directly
// ---------------------------------------------------------------------------

test("Ctrl+Enter opens the apply-preview flow for the active router without applying it", () => {
    const { press, applied, saved, activated } = mountShortcutsBlock({
        activeRouter: "active-lane",
        routers: [{ name: "first-lane" }],
    });
    assert.equal(press({ key: "Enter", ctrlKey: true }), true, "Ctrl+Enter prevents the browser default");
    assert.deepEqual(applied, ["active-lane"], "the shortcut runs doApplyRouter (preview + confirm), never a direct apply");
    assert.deepEqual(saved, [], "Ctrl+Enter never touches the routing save flow");
    assert.deepEqual(activated, []);
});

test("Cmd+Enter is the macOS variant of the same flow", () => {
    const { press, applied } = mountShortcutsBlock({ activeRouter: "active-lane" });
    assert.equal(press({ key: "Enter", metaKey: true }), true);
    assert.deepEqual(applied, ["active-lane"]);
});

test("Ctrl/Cmd+Enter falls back to the first router when no router is active", () => {
    const { press, applied } = mountShortcutsBlock({
        routers: [{ name: "first-lane" }, { name: "second-lane" }],
    });
    assert.equal(press({ key: "Enter", ctrlKey: true }), true);
    assert.deepEqual(applied, ["first-lane"]);
});

test("Ctrl/Cmd+Enter without any router only reports the empty registry", () => {
    const { press, applied, statusMessages } = mountShortcutsBlock({ routers: [] });
    assert.equal(press({ key: "Enter", ctrlKey: true }), true);
    assert.deepEqual(applied, []);
    assert.equal(statusMessages.length, 1);
    assert.match(statusMessages[0].text, /No hay routers/);
});

test("Ctrl/Cmd+Enter is ignored while a modal is open (including the apply-preview modal)", () => {
    // The apply-preview modal (modalChrome → .fb-backdrop) focuses its confirm
    // button, so the native Enter there is the expected confirmation; the
    // global handler must not stack a second preview on top of it.
    const { press, applied } = mountShortcutsBlock({ modalOpen: true, activeRouter: "active-lane" });
    assert.equal(press({ key: "Enter", ctrlKey: true }), false);
    assert.equal(press({ key: "Enter", metaKey: true }), false);
    assert.deepEqual(applied, []);
});

test("Ctrl/Cmd+Enter never fires inside inputs, textareas or contenteditables", () => {
    for (const target of [
        { tagName: "INPUT" },
        { tagName: "TEXTAREA" },
        { tagName: "DIV", isContentEditable: true },
    ]) {
        const { press, applied } = mountShortcutsBlock({ activeRouter: "active-lane" });
        assert.equal(press({ key: "Enter", ctrlKey: true, target }), false, "Ctrl+Enter ignored in " + target.tagName);
        assert.equal(press({ key: "Enter", metaKey: true, target }), false, "Cmd+Enter ignored in " + target.tagName);
        assert.deepEqual(applied, []);
    }
});

test("plain Enter, Alt+Enter and already-prevented events are ignored", () => {
    const { press, applied } = mountShortcutsBlock({ activeRouter: "active-lane" });
    assert.equal(press({ key: "Enter" }), false, "Enter alone is not the shortcut");
    assert.equal(press({ key: "Enter", altKey: true }), false, "Alt+Enter is not the shortcut");
    assert.equal(press({ key: "Enter", ctrlKey: true, defaultPrevented: true }), false, "an already handled event is left alone");
    assert.deepEqual(applied, []);
});

// ---------------------------------------------------------------------------
// Guards: typing focus and open modals win over the shortcuts
// ---------------------------------------------------------------------------

test("shortcuts never fire while the focus is in an input, textarea or contenteditable", () => {
    for (const target of [
        { tagName: "INPUT" },
        { tagName: "TEXTAREA" },
        { tagName: "DIV", isContentEditable: true },
    ]) {
        const { press, saved, activated, searchInput } = mountShortcutsBlock();
        assert.equal(press({ key: "s", ctrlKey: true, target }), false, "Ctrl+S ignored in " + (target.tagName));
        assert.equal(press({ key: "/", target }), false, '"/" ignored in ' + (target.tagName));
        assert.equal(press({ key: "2", code: "Digit2", altKey: true, target }), false, "Alt+2 ignored in " + (target.tagName));
        assert.deepEqual(saved, []);
        assert.deepEqual(activated, []);
        assert.equal(searchInput.focused, false);
    }
});

test("shortcuts never fire while a modal is open", () => {
    const { press, saved, activated, searchInput } = mountShortcutsBlock({ modalOpen: true });
    assert.equal(press({ key: "s", ctrlKey: true }), false);
    assert.equal(press({ key: "/" }), false);
    assert.equal(press({ key: "1", code: "Digit1", altKey: true }), false);
    assert.deepEqual(saved, []);
    assert.deepEqual(activated, []);
    assert.equal(searchInput.focused, false);
});

test("unrelated keys and already-prevented events are ignored", () => {
    const { press, saved, activated } = mountShortcutsBlock();
    assert.equal(press({ key: "Enter" }), false);
    assert.equal(press({ key: "s" }), false, "Ctrl+S requires the modifier");
    assert.equal(press({ key: "S", ctrlKey: true, defaultPrevented: true }), false, "an already handled event is left alone");
    assert.deepEqual(saved, []);
    assert.deepEqual(activated, []);
});

// ---------------------------------------------------------------------------
// Documentation in the guide tab (ES/EN) and the assembled document
// ---------------------------------------------------------------------------

test("the guide tab documents the shortcuts in both languages", () => {
    const html = guideHtml();
    assert.ok(html.includes("Atajos de teclado"), "ES heading");
    assert.ok(html.includes("Keyboard shortcuts"), "EN heading");
    assert.ok(html.includes("Ctrl+S"));
    assert.ok(html.includes("Ctrl+Enter"), "issue #790 shortcut is documented");
    assert.ok(html.includes("Alt+1 … Alt+6"));
    // Every shortcut description ships the ES/EN span pair like the rest of the guide.
    const section = html.slice(html.indexOf("Atajos de teclado"));
    assert.ok(/<span class="ie">Guarda el enrutado[^<]*<\/span><span class="ien">Saves the routing/.test(section), "Ctrl+S ES/EN pair");
    assert.ok(/<span class="ie">Abre la pestaña Catálogo[^<]*<\/span><span class="ien">Opens the Catalog tab/.test(section), '"/" ES/EN pair');
    assert.ok(/<span class="ie">Cambia de pestaña[^<]*<\/span><span class="ien">Switches tabs/.test(section), "Alt+N ES/EN pair");
    assert.ok(/<span class="ie">Aplica el router activo[^<]*<\/span><span class="ien">Applies the active router/.test(section), "Ctrl+Enter ES/EN pair");
});

test("the rendered canvas embeds the shortcut handler", () => {
    const html = renderHtml(FIXTURE);
    assert.ok(html.includes("handleGlobalShortcut"), "the assembled client script wires the global keydown handler");
    assert.ok(html.includes("Atajos de teclado"), "the guide section is part of the rendered document");
});

// Issue #667: a11y of the canvas tab bar. The tab bar ships the ARIA tabs
// pattern in the static HTML (role=tablist / role=tab / aria-controls on the
// buttons and role=tabpanel / aria-labelledby on the panels) and the embedded
// client script wires Arrow/Home/End keyboard navigation over it. These tests
// pin both halves: the markup strings and the sliced keyboard block executed
// in a node:vm sandbox with toy DOM nodes (same slicing pattern the SSE tests
// use for the embedded client-actions source).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import {
    tabsHtml,
    routingHtml,
    routersHtml,
    catalogHtml,
    benchHtml,
    sceneHtml,
    guideHtml,
} from "../renderer/body-strings.mjs";
import { CLIENT_ACTIONS } from "../renderer/client-actions.mjs";

const TAB_NAMES = ["routing", "routers", "catalog", "bench", "scene", "guide"];
const PANEL_SECTIONS = {
    routing: routingHtml(),
    routers: routersHtml(),
    catalog: catalogHtml(),
    bench: benchHtml(),
    scene: sceneHtml(),
    guide: guideHtml(),
};

test("tab bar markup carries the ARIA tabs pattern", () => {
    const html = tabsHtml();
    assert.match(html, /<nav class="tabs" id="tabs" role="tablist">/);
    for (const name of TAB_NAMES) {
        assert.ok(html.includes(`data-tab="${name}" role="tab"`), `${name}: button has role="tab"`);
        assert.ok(html.includes(`id="tab-${name}"`), `${name}: button id for aria-labelledby`);
        assert.ok(html.includes(`aria-controls="panel-${name}"`), `${name}: aria-controls targets the panel`);
    }
    // Roving tabindex: only the initially selected tab is a tab stop.
    assert.match(html, /data-tab="routing"[\s\S]*?aria-selected="true" tabindex="0"/);
    for (const name of TAB_NAMES.filter((n) => n !== "routing")) {
        assert.match(html, new RegExp(`data-tab="${name}"[\\s\\S]*?aria-selected="false" tabindex="-1"`));
    }
});

test("every panel is a tabpanel labelled by its tab", () => {
    for (const [name, html] of Object.entries(PANEL_SECTIONS)) {
        assert.ok(
            html.includes(`data-panel="${name}" id="panel-${name}" role="tabpanel" aria-labelledby="tab-${name}"`),
            `${name}: section wires id/role/aria-labelledby`
        );
    }
});

// ---------------------------------------------------------------------------
// Keyboard navigation block — sliced from the embedded client source
// ---------------------------------------------------------------------------

const BLOCK_START = CLIENT_ACTIONS.indexOf("// Issue #667: tablist keyboard navigation — begin #667 block");
const BLOCK_END = CLIENT_ACTIONS.indexOf("// Issue #667: end #667 block");

function mountTabsBlock() {
    assert.ok(BLOCK_START >= 0, "the #667 keyboard block must be present in CLIENT_ACTIONS");
    assert.ok(BLOCK_END > BLOCK_START, "the #667 keyboard block must be terminated");
    const source = CLIENT_ACTIONS.slice(BLOCK_START, BLOCK_END);

    const buttons = TAB_NAMES.map((name) => {
        const attrs = { "aria-selected": String(name === "routing") };
        return {
            tag: "button",
            dataset: { tab: name },
            attrs,
            setAttribute(n, v) { attrs[n] = String(v); },
            getAttribute(n) { return n in attrs ? attrs[n] : null; },
            focus() { document.activeElement = this; },
        };
    });
    const listeners = {};
    const document = {
        activeElement: null,
        getElementById(id) {
            assert.equal(id, "tabs", "the block only wires the #tabs node");
            return {
                addEventListener(type, fn) { listeners[type] = fn; },
            };
        },
        querySelectorAll(selector) {
            assert.equal(selector, "#tabs button");
            return buttons;
        },
    };

    const activated = [];
    const sandbox = { document, activateTab: (name) => activated.push(name) };
    createContext(sandbox);
    runInContext(source, sandbox);
    assert.equal(typeof listeners.keydown, "function", "the block registers a keydown listener");

    function press(key) {
        let prevented = false;
        listeners.keydown({ key, preventDefault: () => { prevented = true; } });
        return prevented;
    }
    return { buttons, activated, press, active: () => document.activeElement };
}

test("ArrowRight moves focus to the next tab and selects it", () => {
    const { buttons, activated, press, active } = mountTabsBlock();
    buttons[0].focus();
    assert.equal(press("ArrowRight"), true);
    assert.deepEqual(activated, ["routers"]);
    assert.equal(active(), buttons[1], "focus moved to the routers tab");
});

test("ArrowLeft wraps from the first tab to the last", () => {
    const { buttons, activated, press, active } = mountTabsBlock();
    buttons[0].focus();
    press("ArrowLeft");
    assert.deepEqual(activated, ["guide"]);
    assert.equal(active(), buttons[5]);
});

test("Home and End jump to the first and last tab", () => {
    const { buttons, activated, press, active } = mountTabsBlock();
    buttons[2].focus();
    press("End");
    press("Home");
    assert.deepEqual(activated, ["guide", "routing"]);
    assert.equal(active(), buttons[0]);
});

test("unrelated keys are ignored without preventDefault", () => {
    const { activated, press } = mountTabsBlock();
    assert.equal(press("Enter"), false);
    assert.equal(press("a"), false);
    assert.deepEqual(activated, []);
});

// Issue #737: a11y of the guide tab's inner tablist (concepts vs. data
// sources). The markup ships the ARIA tabs pattern in the static HTML
// (role=tablist / role=tab / aria-controls on the buttons and role=tabpanel /
// aria-labelledby + data-active/hidden on the panels) and the embedded client
// script wires Arrow/Home/End/Enter/Space navigation with a roving tabindex.
// These tests pin both halves: the markup strings and the sliced #737 keyboard
// block executed in a node:vm sandbox with toy DOM nodes (same slicing pattern
// the #667 tabs-keyboard-nav tests use for the embedded client sources).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { guideHtml } from "../renderer/body-strings.mjs";
import { CLIENT_GUIDE } from "../renderer/client-guide.mjs";

const GUIDE_TAB_NAMES = ["guide", "sources"];

test("guide tablist markup carries the ARIA tabs pattern", () => {
    const html = guideHtml();
    assert.match(html, /<div class="tabs guide-tabs" id="guideTabs" role="tablist">/);
    for (const name of GUIDE_TAB_NAMES) {
        assert.ok(html.includes(`data-guide-tab="${name}" role="tab"`), `${name}: button has role="tab"`);
        assert.ok(html.includes(`id="guide-tab-${name}"`), `${name}: button id for aria-labelledby`);
        assert.ok(html.includes(`aria-controls="guide-panel-${name}"`), `${name}: aria-controls targets the panel`);
    }
    // Roving tabindex: only the initially selected tab is a tab stop.
    assert.match(html, /data-guide-tab="guide"[\s\S]*?aria-selected="true" tabindex="0"/);
    assert.match(html, /data-guide-tab="sources"[\s\S]*?aria-selected="false" tabindex="-1"/);
});

test("guide tabpanels are labelled by their tab and hide when inactive", () => {
    const html = guideHtml();
    assert.ok(
        html.includes(`id="guide-panel-guide" role="tabpanel" aria-labelledby="guide-tab-guide" data-active="true"`),
        "guide panel wires id/role/aria-labelledby and starts active"
    );
    assert.ok(
        html.includes(`id="guide-panel-sources" role="tabpanel" aria-labelledby="guide-tab-sources" data-active="false" hidden`),
        "sources panel wires id/role/aria-labelledby and starts hidden"
    );
    // The definition hosts the renderer fills keep their ids.
    assert.ok(html.includes(`id="guideDefs"`));
    assert.ok(html.includes(`id="sourceDefs"`));
    assert.ok(html.includes(`id="sourceMeta"`));
});

// ---------------------------------------------------------------------------
// Keyboard navigation block — sliced from the embedded client source
// ---------------------------------------------------------------------------

const BLOCK_START = CLIENT_GUIDE.indexOf("// Issue #737: guide tablist keyboard navigation — begin #737 block");
const BLOCK_END = CLIENT_GUIDE.indexOf("// Issue #737: end #737 block");

function mountGuideBlock() {
    assert.ok(BLOCK_START >= 0, "the #737 keyboard block must be present in CLIENT_GUIDE");
    assert.ok(BLOCK_END > BLOCK_START, "the #737 keyboard block must be terminated");
    const source = CLIENT_GUIDE.slice(BLOCK_START, BLOCK_END);

    const buttons = GUIDE_TAB_NAMES.map((name) => {
        const attrs = { "aria-selected": String(name === "guide"), tabindex: name === "guide" ? "0" : "-1" };
        return {
            tag: "button",
            id: `guide-tab-${name}`,
            dataset: { guideTab: name },
            attrs,
            setAttribute(n, v) { attrs[n] = String(v); },
            getAttribute(n) { return n in attrs ? attrs[n] : null; },
            focus() { document.activeElement = this; },
        };
    });
    const panels = GUIDE_TAB_NAMES.map((name) => ({
        id: `guide-panel-${name}`,
        hidden: name !== "guide",
        dataset: { active: String(name === "guide") },
    }));
    const listeners = {};
    const document = {
        activeElement: null,
        getElementById(id) {
            assert.equal(id, "guideTabs", "the block only wires the #guideTabs node");
            return {
                addEventListener(type, fn) { listeners[type] = fn; },
            };
        },
        querySelectorAll(selector) {
            assert.ok(
                selector === "#guideTabs button" || selector === "#guideTabs [role=tabpanel]",
                `unexpected selector: ${selector}`
            );
            return selector === "#guideTabs button" ? buttons : panels;
        },
    };

    const sandbox = { document };
    createContext(sandbox);
    runInContext(source, sandbox);
    assert.equal(typeof listeners.click, "function", "the block registers a click listener");
    assert.equal(typeof listeners.keydown, "function", "the block registers a keydown listener");

    function press(key) {
        let prevented = false;
        listeners.keydown({ key, preventDefault: () => { prevented = true; } });
        return prevented;
    }
    function click(button) {
        listeners.click({ target: { closest: (sel) => (sel === "button[data-guide-tab]" ? button : null) } });
    }
    return {
        buttons,
        panels,
        press,
        click,
        active: () => document.activeElement,
        selected: () => buttons.filter((b) => b.getAttribute("aria-selected") === "true").map((b) => b.dataset.guideTab),
        visiblePanel: () => panels.filter((p) => !p.hidden).map((p) => p.id),
    };
}

test("ArrowRight activates the next guide tab and moves focus", () => {
    const { buttons, panels, press, active, selected, visiblePanel } = mountGuideBlock();
    buttons[0].focus();
    assert.equal(press("ArrowRight"), true);
    assert.deepEqual(selected(), ["sources"]);
    assert.equal(active(), buttons[1], "focus moved to the sources tab");
    assert.equal(buttons[0].getAttribute("tabindex"), "-1");
    assert.equal(buttons[1].getAttribute("tabindex"), "0");
    assert.deepEqual(visiblePanel(), ["guide-panel-sources"]);
    assert.equal(panels[1].dataset.active, "true");
    assert.equal(panels[0].dataset.active, "false");
});

test("ArrowLeft wraps from the first guide tab to the last", () => {
    const { buttons, press, active, selected } = mountGuideBlock();
    buttons[0].focus();
    press("ArrowLeft");
    assert.deepEqual(selected(), ["sources"]);
    assert.equal(active(), buttons[1]);
});

test("Home and End jump to the first and last guide tab", () => {
    const { buttons, press, active, selected } = mountGuideBlock();
    buttons[0].focus();
    press("End");
    assert.deepEqual(selected(), ["sources"]);
    press("Home");
    assert.deepEqual(selected(), ["guide"]);
    assert.equal(active(), buttons[0]);
});

test("Enter and Space activate the focused guide tab", () => {
    const { buttons, press, active, selected } = mountGuideBlock();
    // A focused-but-not-selected tab: Enter selects it.
    buttons[1].focus();
    assert.equal(press("Enter"), true);
    assert.deepEqual(selected(), ["sources"]);
    assert.equal(active(), buttons[1]);
    // Space on the sources tab likewise re-activates it (idempotent).
    assert.equal(press(" "), true);
    assert.deepEqual(selected(), ["sources"]);
});

test("clicking a guide tab button activates it", () => {
    const { buttons, click, selected, visiblePanel } = mountGuideBlock();
    click(buttons[1]);
    assert.deepEqual(selected(), ["sources"]);
    assert.deepEqual(visiblePanel(), ["guide-panel-sources"]);
});

test("unrelated keys are ignored without preventDefault", () => {
    const { press, selected } = mountGuideBlock();
    assert.equal(press("a"), false);
    assert.equal(press("Tab"), false);
    assert.deepEqual(selected(), ["guide"]);
});

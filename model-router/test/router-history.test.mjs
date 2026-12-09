// Issue #915: the «Historial» (router history) panel. Pins the pure display
// contract (data + empty state + malformed payloads), that the rendered canvas
// carries the section, and — like router-health.mjs (#890) — that the module
// stays pure: no server or hot-path imports.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { historyEmptyText, historyEntryText, historyRows, historySummary, isKnownHistoryEvent } from "../renderer/router-history.mjs";
import { renderHtml } from "../renderer/index.mjs";
import { FIXTURE } from "./fixtures/renderer-state.mjs";

const PAYLOAD = {
    entries: [
        { at: "2026-01-02T00:00:00.000Z", event: "router-restore", router: "review-router" },
        { at: "2026-01-01T00:00:00.000Z", event: "router-save", router: "bulk-lane" },
    ],
    limit: 20,
    undos: 2,
    persistence: { cap: 500 },
};

// ---- the display contract with data ----------------------------------------

test("historyRows sanitizes entries to { at, event, router }", () => {
    assert.deepEqual(historyRows(PAYLOAD), [
        { at: "2026-01-02T00:00:00.000Z", event: "router-restore", router: "review-router" },
        { at: "2026-01-01T00:00:00.000Z", event: "router-save", router: "bulk-lane" },
    ]);
    // Garbage degrades to empty rows, never throws and never drops the shape.
    assert.deepEqual(historyRows(undefined), []);
    assert.deepEqual(historyRows({ entries: "nope" }), []);
    assert.deepEqual(historyRows({ entries: [null, 3, { at: "x" }] }), [{ at: "x", event: "", router: null }]);
});

test("historyEntryText formats one triple in ES + EN and degrades blanks to n/a", () => {
    assert.equal(historyEntryText({ at: "T", event: "router-save", router: "bulk-lane" }, "es"), "T · router-save · router: bulk-lane");
    assert.equal(historyEntryText({ at: "T", event: "router-save", router: "bulk-lane" }, "en"), "T · router-save · router: bulk-lane");
    assert.equal(historyEntryText({ at: "T", event: "router-save" }, "es"), "T · router-save");
    assert.equal(historyEntryText({ at: "", event: null, router: "  " }, "es"), "n/a · n/a");
    assert.equal(historyEntryText(undefined, "en"), "n/a");
});

test("isKnownHistoryEvent recognises the server's fixed vocabulary", () => {
    assert.equal(isKnownHistoryEvent("router-restore"), true);
    assert.equal(isKnownHistoryEvent("router-save"), true);
    assert.equal(isKnownHistoryEvent("router-import-bulk"), true);
    assert.equal(isKnownHistoryEvent("router-unknown"), false);
    assert.equal(isKnownHistoryEvent(""), false);
    assert.equal(isKnownHistoryEvent(null), false);
});

test("historySummary counts entries, reports the persistence cap and the undo depth", () => {
    assert.equal(historySummary(PAYLOAD, "es"), "2 entradas · límite 500 · 2 nivel(es) de deshacer disponibles");
    assert.equal(historySummary(PAYLOAD, "en"), "2 entries · cap 500 · 2 undo level(s) available");
    const single = { entries: [{ at: "T", event: "router-save", router: "r" }], undos: 1 };
    assert.equal(historySummary(single, "es"), "1 entrada · 1 nivel(es) de deshacer disponibles");
    assert.equal(historySummary(single, "en"), "1 entry · 1 undo level(s) available");
    // Missing/odd values drop their segment instead of printing garbage.
    assert.equal(historySummary({ entries: [{ at: "T", event: "router-save" }], undos: -1 }, "es"), "1 entrada");
    assert.equal(historySummary({ entries: [{ at: "T", event: "router-save" }], persistence: { cap: "x" } }, "en"), "1 entry");
});

// ---- the empty state (sin datos) --------------------------------------------

test("historySummary and historyEmptyText cover the empty state in ES + EN", () => {
    assert.equal(historySummary({}, "es"), "sin entradas todavía");
    assert.equal(historySummary(undefined, "en"), "no entries yet");
    assert.equal(historySummary({ entries: [] }, "es"), "sin entradas todavía");
    assert.match(historyEmptyText("es"), /Sin entradas todavía/);
    assert.match(historyEmptyText("en"), /No entries yet/);
});

// ---- the rendered canvas carries the section ---------------------------------

test("the rendered canvas keeps the history section (issue #915)", () => {
    const html = renderHtml(FIXTURE);
    assert.ok(html.includes('id="routerHistoryList"'), "the history <ul> must be rendered");
    assert.ok(html.includes('id="routerHistoryStatus"'), "the aria-live status line must be rendered");
    assert.ok(html.includes("routerHistoryRefresh"), "the refresh button must be present");
    assert.ok(html.includes("routerHistoryRestore"), "the restore button must be present");
    assert.ok(html.includes(">Historial<") || html.includes("Historial</span>"), "the section title must be present");
});

// ---- no extra work in the routerDecide hot path ------------------------------

test("router-history.mjs stays pure: no imports at all, no server or hot-path code", () => {
    const source = readFileSync(new URL("../renderer/router-history.mjs", import.meta.url), "utf8");
    const imports = [...source.matchAll(/from\s+"\.\.?\/([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(imports, [], "the module imports nothing");
    assert.equal(/innerHTML|document\.|window\./.test(source), false, "no DOM access in the pure module");
});

test("workflow.mjs (routerDecide hot path) contains no history-panel reference", () => {
    const source = readFileSync(new URL("../workflow.mjs", import.meta.url), "utf8");
    assert.equal(/routerHistory|router-history|Historial/i.test(source), false, "workflow.mjs must not reference the history panel");
});

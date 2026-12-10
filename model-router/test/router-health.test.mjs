// Issue #890: the «Salud» router-health panel. Pins three things the issue
// asks for: the pure display contract (with data AND the empty state), the
// rendered canvas carrying the section, and — like the drift feature (#878) —
// that the hot path stays untouched: workflow.mjs never references the panel
// and the pure module never pulls in server/hot-path code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { activePins, driftValue, metricsValue, routerHealthRows } from "../renderer/router-health.mjs";
import { renderHtml } from "../renderer/index.mjs";
import { FIXTURE } from "./fixtures/renderer-state.mjs";

const DRIFT = {
    checked: true,
    stale: [
        { name: "bulk-lane", staleIds: [{ id: "vendor-a/removed", field: "models", route: "gone", reason: "unknown" }] },
        { name: "fancy-lane", staleIds: [{ id: "legacy", field: "fallbackOrder", route: null, reason: "ambiguous" }] },
    ],
};

const METRICS = {
    history: [{ at: "2026-01-01T00:00:00.000Z", event: "apply", router: "bulk-lane" }],
    metrics: {
        totals: { applyOk: 3, applyFail: 1, importOk: 2, undoOk: 4 },
        routers: { "bulk-lane": { applyOk: 3, applyFail: 1, importOk: 2 } },
    },
};

const TRAIL = { servedBy: "vendor-a/served", fallbackUsed: true, attempts: [{ model: "vendor-a/primary", outcome: "error" }, { model: "vendor-a/served", outcome: "ok" }] };

// ---- the display contract with data ----------------------------------------

test("routerHealthRows renders the four panels with data (ES + EN)", () => {
    const es = routerHealthRows({ drift: DRIFT, pins: ["plan: vendor-a/plan", "explore: vendor-b/search"], trail: TRAIL, metrics: METRICS }, "es");
    assert.deepEqual(es, [
        ["Drift de routers", "bulk-lane: vendor-a/removed (unknown) · fancy-lane: legacy (ambiguous)"],
        ["Pins activos", "plan: vendor-a/plan, explore: vendor-b/search"],
        ["Último failover", "Servido por: vendor-a/served · Fallback usado: sí · Intentos: vendor-a/primary: error, vendor-a/served: ok"],
        ["Métricas", "aplicar OK: 3 · fallo al aplicar: 1 · importar OK: 2 · deshacer OK: 4 · routers: 1"],
    ]);
    const en = routerHealthRows({ drift: DRIFT, pins: ["plan: vendor-a/plan"], trail: TRAIL, metrics: METRICS }, "en");
    assert.deepEqual(en, [
        ["Router drift", "bulk-lane: vendor-a/removed (unknown) · fancy-lane: legacy (ambiguous)"],
        ["Active pins", "plan: vendor-a/plan"],
        ["Last failover", "Served by: vendor-a/served · Fallback used: yes · Attempts: vendor-a/primary: error, vendor-a/served: ok"],
        ["Metrics", "apply OK: 3 · apply fail: 1 · import OK: 2 · undo OK: 4 · routers: 1"],
    ]);
});

test("the failover row reuses the #877 trail contract verbatim", async () => {
    const { formatFailoverTrail } = await import("../renderer/failover-trail.mjs");
    const rows = routerHealthRows({ trail: TRAIL }, "es");
    assert.equal(rows[2][1], formatFailoverTrail(TRAIL, "es"));
});

// ---- the empty state (sin datos) --------------------------------------------

test("routerHealthRows degrades every missing piece to the empty state", () => {
    assert.deepEqual(routerHealthRows({}, "es"), [
        ["Drift de routers", "n/a"],
        ["Pins activos", "n/a"],
        ["Último failover", "Servido por: n/a · Fallback usado: n/a · Intentos: n/a"],
        ["Métricas", "n/a"],
    ]);
    assert.deepEqual(routerHealthRows({ pins: [] }, "en"), [
        ["Router drift", "n/a"],
        ["Active pins", "(no pins)"],
        ["Last failover", "Served by: n/a · Fallback used: n/a · Attempts: n/a"],
        ["Metrics", "n/a"],
    ]);
});

test("an unchecked drift (empty catalog) reports the unchecked state, not stale ids", () => {
    assert.equal(driftValue({ checked: false, stale: [] }, "es"), "sin comprobar (catálogo vacío)");
    assert.equal(driftValue({ checked: false, stale: [] }, "en"), "unchecked (empty catalog)");
    assert.equal(driftValue({ checked: true, stale: [] }, "es"), "sin ids obsoletos");
    assert.equal(driftValue(null, "es"), "n/a");
    assert.equal(driftValue("garbage", "en"), "n/a");
});

test("metricsValue ignores malformed snapshots", () => {
    assert.equal(metricsValue({ metrics: { totals: {} } }, "es"), "aplicar OK: 0 · fallo al aplicar: 0 · importar OK: 0 · deshacer OK: 0 · routers: 0");
    assert.equal(metricsValue({ metrics: { totals: { applyOk: "3" } } }, "es"), "aplicar OK: 0 · fallo al aplicar: 0 · importar OK: 0 · deshacer OK: 0 · routers: 0");
    assert.equal(metricsValue(undefined, "es"), "n/a");
});

// ---- active pins ------------------------------------------------------------

test("activePins lists role and subagent pins in the fixed order", () => {
    const state = {
        roles: { orchestrate: { model: "vendor-a/orch" }, plan: { model: "" }, execute: { model: "vendor-a/exec" }, verify: {} },
        subagents: { agents: { explore: { model: "vendor-b/search" }, review: {}, "code-review": { model: "vendor-c/review" } } },
    };
    assert.deepEqual(activePins(state), [
        "orchestrate: vendor-a/orch",
        "execute: vendor-a/exec",
        "explore: vendor-b/search",
        "code-review: vendor-c/review",
    ]);
    assert.deepEqual(activePins({}), []);
    assert.deepEqual(activePins(null), []);
});

// ---- the rendered canvas carries the section ---------------------------------

test("the rendered canvas keeps the router health section (issue #890)", () => {
    const html = renderHtml(FIXTURE);
    assert.ok(html.includes('id="routerHealth"'), "the health panel container must be rendered");
    assert.ok(html.includes('id="routerHealthDesc"'), "the health panel description paragraph must exist (#964)");
    assert.ok(html.includes(">Salud<") || html.includes("Salud</span>"), "the section title must be present");
});

// ---- no extra work in the routerDecide hot path ------------------------------

test("workflow.mjs (routerDecide hot path) contains no health-panel reference", () => {
    const source = readFileSync(new URL("../workflow.mjs", import.meta.url), "utf8");
    assert.equal(/routerHealth|router-health|Salud/i.test(source), false, "workflow.mjs must not reference the health panel");
});

test("router-health.mjs stays pure: only the #877 trail contract, no server or hot-path imports", () => {
    const source = readFileSync(new URL("../renderer/router-health.mjs", import.meta.url), "utf8");
    const imports = [...source.matchAll(/from\s+"\.\.?\/([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(imports, ["failover-trail.mjs"], "the module may only reuse the pure trail contract");
});

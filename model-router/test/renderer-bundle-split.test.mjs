// Issue #920 guard: the heavy «Salud» (#890) and «Historial» (#915) buckets
// must stay out of the eager inline entry so first paint keeps only the
// default tabs. The panel implementations live in the on-demand chunks
// renderer/client-health.mjs and renderer/client-history.mjs, served at
// /panels/health.js and /panels/history.js when the Routers tab activates.
// Issue #942 extends the ratchet: the «Guía»/fuentes/playground bucket
// (renderer/client-guide.mjs) also left the eager entry, served at
// /panels/guide.js on Guide-tab activation, and the guard now pins an eager
// byte budget read from scripts/renderer-bundle.baseline.json.
// Issue #963 (round 2) extends it again: the 3D scene (renderer/client-scene.mjs)
// and the Bench panel renderers (renderer/client-bench-panel.mjs) left the
// eager entry too, served at /panels/scene.js and /panels/bench-panel.js.
// Issue #981 (round 3) extends it once more: the saved-routers tab
// (renderer/client-routers.mjs, incl. client-routers-core.mjs) left the eager
// entry too, served at /panels/routers.js on Routers-tab activation, and the
// budget gained a small marginPercent so noise never reddens CI while a
// regressive re-integration still fails.
// If someone merges the buckets back into the eager entry, this test fails —
// same ratchet idea as the issue #103 golden-pin guard.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const HERE = fileURLToPath(new URL(".", import.meta.url));

const { CLIENT_CORE, CLIENT_CATALOG, CLIENT_BENCH } = await import("../renderer/catalog-view.mjs");
const { CLIENT_ROUTING, CLIENT_ROUTERS, CLIENT_ACTIONS } = await import("../renderer/routing-view.mjs");
const { CLIENT_SCENE } = await import("../renderer/client-scene.mjs");
const { CLIENT_BENCH_PANEL } = await import("../renderer/client-bench-panel.mjs");
const { CLIENT_HEALTH } = await import("../renderer/client-health.mjs");
const { CLIENT_HISTORY } = await import("../renderer/client-history.mjs");
const { CLIENT_GUIDE } = await import("../renderer/client-guide.mjs");

// Same concatenation order as renderer/index.mjs — the inline <script> entry.
// Issue #963: CLIENT_SCENE left this join (on-demand /panels/scene.js chunk).
// Issue #981: CLIENT_ROUTERS left this join too (on-demand /panels/routers.js).
const EAGER_CLIENT = "\n" + [CLIENT_CORE, CLIENT_ROUTING, CLIENT_CATALOG, CLIENT_BENCH, CLIENT_ACTIONS].join("\n") + "\n";

// Implementation markers of the moved buckets (definitions, not call sites —
// the eager loader plumbing may still reference the function names).
const EAGER_FORBIDDEN = [
    "function routerHealthPins",
    "function routerHealthDriftText",
    "function routerHealthMetricsText",
    "function routerHealthTrailText",
    "function renderRouterHealth",
    "function routerHistoryClean",
    "function routerHistoryRows",
    "function routerHistorySummaryText",
    "function renderRouterHistory",
    "async function loadRouterHealth",
    "async function loadRouterHistory",
    "function restoreHistorySnapshot",
    "async function doRestoreHistory",
    // Issue #942: guide/sources/playground definitions must not return either.
    "function renderGuide",
    "function renderSources",
    "function renderPlaygroundRouters",
    "function runPlayground",
    "function activateGuideTab",
    // Issue #963 (round 2): scene + bench panel definitions must not return.
    "function disposeScene",
    "async function ensureScene",
    "function renderSceneLegend",
    "function renderProfile",
    "function scatterPoints",
    "function renderScatter",
    "function benchValue",
    "function renderBenchTable",
    "function renderBenchMeta",
    // Issue #981 (round 3): saved-routers definitions must not return either.
    "function renderRouters",
    "function renderUndoInfo",
    "function wireRoutersTab",
    "function renderRouterEditor",
    "async function doApplyRouter",
    "async function doSaveRouter",
    "function confirmDeleteRouter",
];

test("issue #920: heavy panel buckets stay out of the eager inline entry", () => {
    for (const marker of EAGER_FORBIDDEN) {
        assert.ok(!EAGER_CLIENT.includes(marker), `eager entry must not contain ${JSON.stringify(marker)}`);
    }
    // The on-demand loader plumbing lives in the eager core (issue #920).
    assert.match(EAGER_CLIENT, /function ensurePanelChunk/);
    assert.match(EAGER_CLIENT, /\/panels\/health\.js/);
    assert.match(EAGER_CLIENT, /\/panels\/history\.js/);
    // Issue #942: the guide chunk loader plumbing lives in the eager core too.
    assert.match(EAGER_CLIENT, /\/panels\/guide\.js/);
    assert.match(EAGER_CLIENT, /ensurePanelChunk\("guide"/);
    // Issue #963: the scene + bench-panel loader plumbing lives in the core too.
    assert.match(EAGER_CLIENT, /\/panels\/scene\.js/);
    assert.match(EAGER_CLIENT, /\/panels\/bench-panel\.js/);
    assert.match(EAGER_CLIENT, /ensurePanelChunk\("scene"/);
    assert.match(EAGER_CLIENT, /ensurePanelChunk\("benchPanel"/);
    // Issue #981 (round 3): the routers loader plumbing lives in the core too.
    assert.match(EAGER_CLIENT, /\/panels\/routers\.js/);
    assert.match(EAGER_CLIENT, /ensurePanelChunk\("routers"/);
});

test("issue #981: the saved-routers bucket lives in the on-demand routers chunk", () => {
    assert.match(CLIENT_ROUTERS, /function renderRouters/);
    assert.match(CLIENT_ROUTERS, /function wireRoutersTab/);
    assert.match(CLIENT_ROUTERS, /async function doApplyRouter/);
    assert.match(CLIENT_ROUTERS, /function renderRouterEditor/);
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML/.test(CLIENT_ROUTERS), "routers chunk must not use innerHTML");
    // The eager entry keeps only the deferred-priming shim, never the bodies.
    assert.match(EAGER_CLIENT, /function primeRoutersChunk/);
});

test("issue #942: the guide/sources/playground bucket lives in the on-demand guide chunk", () => {
    assert.match(CLIENT_GUIDE, /function renderGuide/);
    assert.match(CLIENT_GUIDE, /function renderSources/);
    assert.match(CLIENT_GUIDE, /function renderPlaygroundRouters/);
    assert.match(CLIENT_GUIDE, /function runPlayground/);
    assert.match(CLIENT_GUIDE, /\/routers\/playground/);
    // Comments may mention the word; only real DOM-assignment usage counts.
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML/.test(CLIENT_GUIDE), "guide chunk must not use innerHTML");
    // The eager entry keeps only the deferred-priming shim, never the bodies.
    assert.match(EAGER_CLIENT, /function primeGuideChunk/);
});

test("issue #942: eager entry stays within the recorded byte budget", () => {
    // Budget ratchet (issue #942, tightened by #963 and #981): same numbers
    // the analyze-renderer-bundle.mjs --gate checks, asserted here so
    // `npm test` alone catches regressions. Issue #981 adds the small
    // marginPercent so measurement noise never reddens CI.
    const baseline = JSON.parse(readFileSync(join(HERE, "..", "..", "scripts", "renderer-bundle.baseline.json"), "utf8"));
    const limit = Math.floor(baseline.eagerBytes * (1 + (baseline.marginPercent ?? 0) / 100));
    // Sum the module bytes the same way analyze-renderer-bundle.mjs does
    // (the join separators are plumbing, not payload).
    const eagerBytes = [CLIENT_CORE, CLIENT_ROUTING, CLIENT_CATALOG, CLIENT_BENCH, CLIENT_ACTIONS]
        .reduce((sum, mod) => sum + Buffer.byteLength(mod, "utf8"), 0);
    assert.ok(
        eagerBytes <= limit,
        `eager entry regressed past the budget: ${eagerBytes} bytes > ${limit} bytes (baseline ${baseline.eagerBytes} + margin, +${eagerBytes - limit})`
    );
    // The moved bucket must stay a meaningful trim (issue #942: ≥10 KB).
    assert.ok(
        Buffer.byteLength(CLIENT_GUIDE, "utf8") >= 10240,
        `guide chunk shrank below the 10 KB moved out of the eager entry (${Buffer.byteLength(CLIENT_GUIDE, "utf8")} bytes)`
    );
    // Issue #963 (round 2): the scene and bench-panel chunks must carry the
    // bytes they moved out of the eager entry (scene ≥20 KB, panel ≥10 KB).
    assert.ok(
        Buffer.byteLength(CLIENT_SCENE, "utf8") >= 20480,
        `scene chunk shrank below the 20 KB moved out of the eager entry (${Buffer.byteLength(CLIENT_SCENE, "utf8")} bytes)`
    );
    assert.ok(
        Buffer.byteLength(CLIENT_BENCH_PANEL, "utf8") >= 10240,
        `bench-panel chunk shrank below the 10 KB moved out of the eager entry (${Buffer.byteLength(CLIENT_BENCH_PANEL, "utf8")} bytes)`
    );
    // Issue #981 (round 3): the routers chunk must carry the ~70 KB it moved
    // out of the eager entry (≥60 KB floor guards a half-revert).
    assert.ok(
        Buffer.byteLength(CLIENT_ROUTERS, "utf8") >= 61440,
        `routers chunk shrank below the 60 KB moved out of the eager entry (${Buffer.byteLength(CLIENT_ROUTERS, "utf8")} bytes)`
    );
});

test("issue #963: scene and bench-panel buckets live in the on-demand chunks", () => {
    assert.match(CLIENT_SCENE, /async function ensureScene/);
    assert.match(CLIENT_SCENE, /function renderSceneLegend/);
    assert.match(CLIENT_SCENE, /function disposeScene/);
    assert.match(CLIENT_SCENE, /\/vendor\/three\.module\.min\.js/);
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML/.test(CLIENT_SCENE), "scene chunk must not use innerHTML");
    assert.match(CLIENT_BENCH_PANEL, /function renderProfile/);
    assert.match(CLIENT_BENCH_PANEL, /function renderScatter/);
    assert.match(CLIENT_BENCH_PANEL, /function renderBenchTable/);
    assert.match(CLIENT_BENCH_PANEL, /function renderBenchMeta/);
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML/.test(CLIENT_BENCH_PANEL), "bench-panel chunk must not use innerHTML");
    // The eager entry keeps only the deferred-priming shims, never the bodies.
    assert.match(EAGER_CLIENT, /function primeBenchPanelChunk/);
    assert.match(EAGER_CLIENT, /function primeSceneChunk/);
    assert.match(EAGER_CLIENT, /function primeSceneTab/);
});

test("issue #920: on-demand chunk sources carry the moved panel implementations", () => {
    assert.match(CLIENT_HEALTH, /function renderRouterHealth/);
    assert.match(CLIENT_HEALTH, /async function loadRouterHealth/);
    assert.match(CLIENT_HEALTH, /\/routers\/drift/);
    assert.match(CLIENT_HEALTH, /\/routers\/metrics/);
    // Comments may mention the word; only real DOM-assignment usage counts.
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML/.test(CLIENT_HEALTH), "health chunk must not use innerHTML");
    assert.match(CLIENT_HISTORY, /function renderRouterHistory/);
    assert.match(CLIENT_HISTORY, /async function loadRouterHistory/);
    assert.match(CLIENT_HISTORY, /function restoreHistorySnapshot/);
    assert.match(CLIENT_HISTORY, /async function doRestoreHistory/);
    assert.match(CLIENT_HISTORY, /\/routers\/history\/restore/);
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML/.test(CLIENT_HISTORY), "history chunk must not use innerHTML");
});

test("issue #920: the loopback server exposes the panel chunk routes", () => {
    const meta = readFileSync(join(HERE, "..", "server", "routes", "meta.mjs"), "utf8");
    assert.match(meta, /\/panels\/health\.js/);
    assert.match(meta, /\/panels\/history\.js/);
    // Issue #942: the guide chunk route joins the same fixed allowlist.
    assert.match(meta, /\/panels\/guide\.js/);
    // Issue #963 (round 2): scene + bench-panel join the same allowlist.
    assert.match(meta, /\/panels\/scene\.js/);
    assert.match(meta, /\/panels\/bench-panel\.js/);
    // Issue #981 (round 3): the routers chunk joins the same allowlist.
    assert.match(meta, /\/panels\/routers\.js/);
    assert.match(meta, /panelChunkSource/);
});

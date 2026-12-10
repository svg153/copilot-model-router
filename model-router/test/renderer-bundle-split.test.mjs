// Issue #920 guard: the heavy «Salud» (#890) and «Historial» (#915) buckets
// must stay out of the eager inline entry so first paint keeps only the
// default tabs. The panel implementations live in the on-demand chunks
// renderer/client-health.mjs and renderer/client-history.mjs, served at
// /panels/health.js and /panels/history.js when the Routers tab activates.
// Issue #942 extends the ratchet: the «Guía»/fuentes/playground bucket
// (renderer/client-guide.mjs) also left the eager entry, served at
// /panels/guide.js on Guide-tab activation, and the guard now pins an eager
// byte budget read from scripts/renderer-bundle.baseline.json.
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
const { CLIENT_SCENE } = await import("../renderer/scene-view.mjs");
const { CLIENT_HEALTH } = await import("../renderer/client-health.mjs");
const { CLIENT_HISTORY } = await import("../renderer/client-history.mjs");
const { CLIENT_GUIDE } = await import("../renderer/client-guide.mjs");

// Same concatenation order as renderer/index.mjs — the inline <script> entry.
const EAGER_CLIENT = "\n" + [CLIENT_CORE, CLIENT_ROUTING, CLIENT_ROUTERS, CLIENT_CATALOG, CLIENT_BENCH, CLIENT_SCENE, CLIENT_ACTIONS].join("\n") + "\n";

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
    // Budget ratchet (issue #942): same number the analyze-renderer-bundle.mjs
    // --gate checks, asserted here so `npm test` alone catches regressions.
    const baseline = JSON.parse(readFileSync(join(HERE, "..", "..", "scripts", "renderer-bundle.baseline.json"), "utf8"));
    // Sum the module bytes the same way analyze-renderer-bundle.mjs does
    // (the join separators are plumbing, not payload).
    const eagerBytes = [CLIENT_CORE, CLIENT_ROUTING, CLIENT_ROUTERS, CLIENT_CATALOG, CLIENT_BENCH, CLIENT_SCENE, CLIENT_ACTIONS]
        .reduce((sum, mod) => sum + Buffer.byteLength(mod, "utf8"), 0);
    assert.ok(
        eagerBytes <= baseline.eagerBytes,
        `eager entry regressed past the budget: ${eagerBytes} bytes > ${baseline.eagerBytes} bytes (+${eagerBytes - baseline.eagerBytes})`
    );
    // The moved bucket must stay a meaningful trim (issue #942: ≥10 KB).
    assert.ok(
        Buffer.byteLength(CLIENT_GUIDE, "utf8") >= 10240,
        `guide chunk shrank below the 10 KB moved out of the eager entry (${Buffer.byteLength(CLIENT_GUIDE, "utf8")} bytes)`
    );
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
    assert.match(meta, /panelChunkSource/);
});

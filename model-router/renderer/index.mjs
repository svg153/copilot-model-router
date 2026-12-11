/**
 * Canvas HTML for the model router.
 *
 * The page is a single document with five tabs. It never talks to the host:
 * everything is served by the loopback server in extension.mjs, which injects
 * the initial state through `BOOT` and exposes `/routing`, `/catalog`, `/data`
 * and `/events`.
 *
 * Benchmarks, vendors and prices come from the public snapshot described in
 * ../README.md. Nothing here is specific to a provider or an account.
 */

import { createHash } from "node:crypto";
import { STYLES } from "./styles.mjs";
import { BODY } from "./body.mjs";
// Issue #500: client sections are pulled through the domain barrels
// (catalog / routing) instead of eight individual client-*.mjs files. Issue
// #963 (round 2) moved the scene out of its scene-view barrel too: it now
// loads on demand at /panels/scene.js. Issue #981 (round 3) moved the
// saved-routers tab out of the routing barrel join too: it now loads on
// demand at /panels/routers.js. The remaining CLIENT join order below is
// unchanged (golden-pinned).
import { CLIENT_CORE, CLIENT_CATALOG, CLIENT_BENCH } from "./catalog-view.mjs";
import { CLIENT_ROUTING, CLIENT_ACTIONS } from "./routing-view.mjs";
// Issue #942: the guide/sources/playground bucket (renderer/client-guide.mjs)
// moved out of the eager entry into the on-demand guide chunk, served at
// /panels/guide.js when the Guide tab activates (same pattern as #920).
// Issue #963 (round 2): the 3D scene (renderer/client-scene.mjs, incl.
// client-scene-render.mjs) moved to /panels/scene.js and the Bench panel
// renderers (renderer/client-bench-panel.mjs) to /panels/bench-panel.js;
// neither is needed for first paint, so both left the join below.
// Issue #981 (round 3): the saved-routers bucket (renderer/client-routers.mjs,
// incl. client-routers-core.mjs) moved to /panels/routers.js on Routers-tab
// activation — the default tab is Routing, so the routers panel is not part
// of first paint either.
const CLIENT = "\n" + [CLIENT_CORE, CLIENT_ROUTING, CLIENT_CATALOG, CLIENT_BENCH, CLIENT_ACTIONS].join("\n") + "\n";

/** Serialize a value for embedding inside an inline <script> block. */
export function escapeJsonForScript(value) {
    return JSON.stringify(value ?? null)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}


/**
 * @param {object} options
 * @param {object} options.routing       persisted routing document
 * @param {Array}  options.catalog       normalized catalog groups
 * @param {object} options.benchmarks    { rows, meta, source, repoUrl, snapshotUrl }
 * @param {string[]} options.effortLevels
 * @param {string[]} options.subagentTypes
 * @param {string[]} options.modelPolicies
 * @param {Object}  [options.catalogDiagnostics] availability-table diagnostics for the canvas
 * @param {string}  [options.routerToken]        per-server POST secret echoed back by the canvas
 * @param {string}  [options.routingRevision]    routing.json fingerprint at page load ("absent" when no file)
 * @param {Array}   [options.routers]            saved router definitions (issue #68)
 * @param {string}  [options.routersRevision]    routers directory fingerprint ("absent" when empty)
 * @param {number}  [options.routersUndos]       remaining undo steps for the routers history (issue #166)
 * @param {Object}  [options.failoverTrail]      failover trail of the last routing result (issue #877); null when unknown
 */
export function renderHtml({ routing, catalog, catalogDiagnostics, benchmarks, effortLevels, subagentTypes, modelPolicies, routerToken, routingRevision, routers, routersRevision, routersUndos, failoverTrail }) {
    const boot = {
        routing,
        catalog,
        catalogDiagnostics,
        benchmarks: benchmarks ?? { rows: [], meta: null, source: "none" },
        effortLevels,
        subagentTypes,
        modelPolicies,
        // Per-server secret; POSTs must echo it back (see server.mjs guard).
        routerToken: routerToken ?? "",
        // Content fingerprint of routing.json at page load; echoed on save so
        // the server can refuse to overwrite a newer file (412 conflict).
        routingRevision: routingRevision ?? "absent",
        // Saved router definitions (issue #68) and their directory fingerprint.
        routers: Array.isArray(routers) ? routers : [],
        routersRevision: routersRevision ?? "absent",
        // How many times the routers history can still be walked back (issue #166).
        routersUndos: Number.isFinite(routersUndos) ? Math.max(0, Math.trunc(routersUndos)) : 0,
        // Failover trail of the last routing result (issue #877); null when the
        // server has none to report (the canvas then renders "n/a" rows).
        failoverTrail: failoverTrail && typeof failoverTrail === "object" && !Array.isArray(failoverTrail) ? failoverTrail : null,
    };

    return `<!doctype html>
<html lang="es" data-lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Model Router</title>
<script>
(function () {
    // El script del <head> fija el idioma ANTES de pintar el body: preferencia
    // guardada en localStorage o, si no hay ninguna, el idioma del navegador.
    // CSS decide cuál de las dos cadenas estáticas (.ie / .ien) se ve.
    var lang = "es";
    try {
        var saved = localStorage.getItem("mr-lang");
        if (saved === "es" || saved === "en") lang = saved;
        else if (String(navigator.language || "").toLowerCase().indexOf("en") === 0) lang = "en";
    } catch (e) {}
    var root = document.documentElement;
    root.setAttribute("data-lang", lang);
    root.setAttribute("lang", lang);
})();
</script>
<style>${STYLES}</style>
</head>
<body>
${BODY}
<script>
const BOOT = ${escapeJsonForScript(boot)};
var UI_LANG = document.documentElement.getAttribute("data-lang") === "en" ? "en" : "es";
${CLIENT}
</script>
</body>
</html>
`;
}

/**
 * Issue #464: compute SHA-256 hashes for every inline <script> and <style>
 * block found in `html` and return the CSP source-expression fragments
 * ('sha256-…' values) ready to be inserted into script-src / style-src
 * directives.  Replaces the need for 'unsafe-inline'.
 *
 * Returns { scriptHashes: string[], styleHashes: string[] } where each entry
 * is e.g. "'sha256-abc…='" (with surrounding single quotes as CSP requires).
 */
export function computeInlineHashes(html) {
    const scriptHashes = [];
    const styleHashes  = [];
    // Match <script>…</script> (no type/module attrs — all inline in this page)
    const scriptRe = /<script>([\s\S]*?)<\/script>/g;
    let m;
    while ((m = scriptRe.exec(html)) !== null) {
        const hash = createHash("sha256").update(m[1], "utf8").digest("base64");
        scriptHashes.push(`'sha256-${hash}'`);
    }
    // Match <style>…</style>
    const styleRe = /<style>([\s\S]*?)<\/style>/g;
    while ((m = styleRe.exec(html)) !== null) {
        const hash = createHash("sha256").update(m[1], "utf8").digest("base64");
        styleHashes.push(`'sha256-${hash}'`);
    }
    return { scriptHashes, styleHashes };
}

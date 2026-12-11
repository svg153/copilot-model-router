// Issue #920: deferred load of the on-demand panel chunks.
//
// The «Salud» (#890) and «Historial» (#915) panel code was split out of the
// eager inline entry into renderer/client-health.mjs and
// renderer/client-history.mjs, and is served as same-origin external scripts
// at /panels/health.js and /panels/history.js when the Routers tab first
// activates (the CSP script-src already allows 'self'). Like #309 for the
// renderer, importing the chunk modules lazily keeps them off the server boot
// path and off the eager document; the module promise is cached, so the cost
// is paid at most once per process, and a rejected import resets so the next
// request retries (#323 pattern).

const chunkModules = { health: null, history: null, guide: null, compare: null, scene: null, benchPanel: null, routers: null };

const CHUNK_PATHS = {
    health: "../renderer/client-health.mjs",
    history: "../renderer/client-history.mjs",
    guide: "../renderer/client-guide.mjs",
    // Issue #943: the «Comparar» cost/latency table, served at
    // /panels/compare.js when the Bench tab first activates.
    compare: "../renderer/client-compare.mjs",
    // Issue #963 (round 2): the 3D scene (three.js) and the Bench panel
    // renderers (profile card, scatter plot, leaderboard), served at
    // /panels/scene.js and /panels/bench-panel.js on tab activation.
    scene: "../renderer/client-scene.mjs",
    benchPanel: "../renderer/client-bench-panel.mjs",
    // Issue #981 (round 3): the saved-routers panel (cards, editor, undo,
    // bulk export/import), served at /panels/routers.js on Routers-tab
    // activation.
    routers: "../renderer/client-routers.mjs",
};

const CHUNK_EXPORTS = { health: "CLIENT_HEALTH", history: "CLIENT_HISTORY", guide: "CLIENT_GUIDE", compare: "CLIENT_COMPARE", scene: "CLIENT_SCENE", benchPanel: "CLIENT_BENCH_PANEL", routers: "CLIENT_ROUTERS" };

/** Names of the on-demand panel chunks (the /panels/<name>.js allowlist). */
export function panelChunkNames() {
    return Object.keys(CHUNK_PATHS);
}

/** Renderer file served by a panel chunk name, e.g. "client-guide.mjs". */
export function panelChunkFile(name) {
    const path = CHUNK_PATHS[name];
    return path ? path.split("/").pop() : null;
}

/** Await a panel chunk module, importing it on first use. */
async function loadChunk(name) {
    if (!chunkModules[name]) {
        try {
            chunkModules[name] = await import(CHUNK_PATHS[name]);
        } catch (err) {
            // Issue #323 pattern: reset on rejection so the next call retries.
            chunkModules[name] = null;
            throw err;
        }
    }
    return chunkModules[name];
}

/**
 * Source of a panel chunk for the /panels/<name>.js route, or null when the
 * name is unknown (the route only maps the fixed allowlist). Async because
 * the first call pays the module load.
 */
export async function panelChunkSource(name) {
    if (!CHUNK_PATHS[name]) return null;
    const mod = await loadChunk(name);
    return mod[CHUNK_EXPORTS[name]];
}

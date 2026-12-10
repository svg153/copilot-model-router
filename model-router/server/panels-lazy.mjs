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

const chunkModules = { health: null, history: null };

/** Await a panel chunk module, importing it on first use. */
async function loadChunk(name) {
    if (!chunkModules[name]) {
        try {
            chunkModules[name] = name === "health"
                ? await import("../renderer/client-health.mjs")
                : await import("../renderer/client-history.mjs");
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
 * name is unknown (the route only maps the two fixed names). Async because
 * the first call pays the module load.
 */
export async function panelChunkSource(name) {
    if (name === "health") {
        const { CLIENT_HEALTH } = await loadChunk("health");
        return CLIENT_HEALTH;
    }
    if (name === "history") {
        const { CLIENT_HISTORY } = await loadChunk("history");
        return CLIENT_HISTORY;
    }
    return null;
}

// Issue #309: deferred load of the canvas renderer.
//
// renderer/index.mjs pulls in ~250KB of string-builder modules (styles, body
// and the ten client-*.mjs files). That work is only needed to serve the
// "/" page, but as a static import of routes.mjs it sat on the server's boot
// critical path: parsing it delayed the moment the loopback socket could
// listen. Importing lazily keeps startServer() free of the renderer graph
// until the first index request actually needs it; the module promise is
// cached, so the cost is paid at most once per process.

let rendererModule = null;

/** Await the renderer module, importing it on first use. */
async function loadRenderer() {
    if (!rendererModule) {
        try {
            rendererModule = await import("../renderer/index.mjs");
        } catch (err) {
            // Issue #323: reset on rejection so the next call retries the import.
            // Without this, a corrupt module or syntax error would cache the
            // rejected promise permanently, causing 500 until process restart.
            rendererModule = null;
            throw err;
        }
    }
    return rendererModule;
}

/**
 * Same contract as renderer/index.mjs `renderHtml`, but resolving through the
 * deferred import. Async because the first call pays the module load.
 */
export async function renderHtmlLater(options) {
    const { renderHtml } = await loadRenderer();
    return renderHtml(options);
}

/**
 * Issue #464: lazy wrapper for computeInlineHashes (same module as renderHtml).
 * Returns { scriptHashes, styleHashes } for CSP directives.
 */
export async function computeInlineHashesLater(html) {
    const { computeInlineHashes } = await loadRenderer();
    return computeInlineHashes(html);
}

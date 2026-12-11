// Issue #842: meta routes extracted verbatim from routes.mjs — the immutable
// /vendor/ bundle surface (#770 ETag cache + conditional GET) and the root
// document GET / | /index.html (#787 render cache, #464/#484 CSP hashes,
// #107 no-store). The per-instance caches (vendorCache, rootHtmlCache) live
// in this factory's closure, exactly as they lived in createRequestHandler's
// closure before: every createRequestHandler starts cold, failed entries are
// never cached. Returns true when the request was handled.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
    EFFORT_LEVELS,
    BUILTIN_SUBAGENT_TYPES,
    MODEL_POLICIES,
    applyProviderKillSwitch,
    catalogDiagnostics,
    loadRouting,
    loadRouters,
    routersRevision,
    routersUndoDepth,
    routingRevision,
} from "../../routing.mjs";
import {
    GENERIC_INTERNAL_ERROR,
    sendJson,
} from "../http.mjs";
// Issue #889: trail of the last routerDecide decision (workflow.mjs records
// it); null until the first decide, and the canvas then renders «n/a» rows.
import { lastFailoverTrail } from "../../failover-trail-store.mjs";
// Issue #920: on-demand panel chunks («Salud» #890, «Historial» #915) served
// as same-origin scripts at /panels/<name>.js when the Routers tab activates.
import { panelChunkSource } from "../panels-lazy.mjs";

/**
 * Issue #770: RFC 9110 §8.8.3.2 If-None-Match match for the /vendor/ route.
 * Accepts the `*` wildcard and compares entity tags ignoring the weak
 * (`W/`) validator flag, which is exactly the comparison a cache revalidation
 * needs. Only reached with an already-cached etag, so the inputs are ours.
 */
function etagMatches(ifNoneMatch, etag) {
    const bare = etag.startsWith("W/") ? etag.slice(2) : etag;
    return ifNoneMatch.split(",").some((candidate) => {
        const token = candidate.trim();
        if (token === "*") return true;
        return (token.startsWith("W/") ? token.slice(2) : token) === bare;
    });
}

export function createMetaRoutes({ entry, fetchCatalog, fetchBenchmarks, withDegraded, reportUnexpected, vendorDir, renderHtml, computeInlineHashes }) {
    // Issue #770: in-memory cache for /vendor/ bundles (basename → { body,
    // etag }). The bundled third-party assets are immutable — the same
    // premise as their public, max-age=86400 header and the #107 no-store
    // exception — and vendorDir ships with the installed extension, so a
    // bundle change arrives only via extension update/reinstall, which
    // restarts this process. The cache lifetime is therefore exactly one
    // server process: entries are populated on first serve and never
    // revalidated against disk. Scope is this handler instance, so every
    // createRequestHandler (production server, test fixture) starts cold.
    // Failed reads are never cached, so a later bundle drop still serves.
    const vendorCache = new Map();

    // Issue #787: in-process cache for the rendered root document and its
    // precomputed CSP hashes. Unlike the immutable /vendor/ bundles above, the
    // root page is rebuilt from live state (routing, catalog, benchmarks,
    // routers, revisions and the per-instance token are all embedded in BOOT),
    // so this cache is keyed on a SHA-256 fingerprint of the exact renderHtml
    // inputs instead of assuming the document never changes. A hit means the
    // inputs are byte-identical, so reusing the rendered HTML and hashes is
    // safe; any input change produces a new fingerprint and a miss. Single
    // entry (the last served state) keeps memory bounded — the page has one
    // current shape. This cache is INTERNAL only: the HTTP response still
    // carries Cache-Control: no-store (issue #107), because the document
    // embeds the per-instance router token and must never be served as
    // cacheable. Failed renders (empty CSP hashes, issue #484) are never
    // cached, so a later healthy render still serves. Scope is this handler
    // instance, so every createRequestHandler (production server, test
    // fixture) starts cold.
    let rootHtmlCache = null;

    return async function metaRoutes(req, res, url) {
        if (req.method !== "GET") return false;

        if (url.pathname.startsWith("/vendor/")) {
            const name = url.pathname.slice("/vendor/".length);
            // Basename only, .js only: never let a request walk out of vendor/.
            if (!/^[A-Za-z0-9._-]+\.js$/.test(name) || name.includes("..")) {
                sendJson(res, 404, { error: "not found", code: "not-found" });
                return true;
            }
            try {
                // Issue #770: serve from the in-memory cache after the first
                // disk read instead of re-reading a 300+ KB bundle per request.
                let cached = vendorCache.get(name);
                if (!cached) {
                    const source = await readFile(join(vendorDir, name));
                    cached = {
                        body: source,
                        etag: `W/"${createHash("sha256").update(source).digest("hex").slice(0, 32)}"`,
                    };
                    vendorCache.set(name, cached);
                }
                // Issue #770: conditional GET on the immutable bundle — a
                // cached client revalidates with a bodyless 304 instead of
                // re-downloading the full asset. Weak-tag comparison per
                // RFC 9110 §8.8.3.2.
                const ifNoneMatch = req.headers["if-none-match"];
                if (ifNoneMatch && etagMatches(ifNoneMatch, cached.etag)) {
                    res.writeHead(304, {
                        ETag: cached.etag,
                        "Cache-Control": "public, max-age=86400",
                    });
                    res.end();
                    return true;
                }
                // Deliberate exception to the no-store rule (issue #107):
                // immutable third-party bundle, contains no routing data.
                res.writeHead(200, {
                    "Content-Type": "text/javascript; charset=utf-8",
                    "Cache-Control": "public, max-age=86400",
                    ETag: cached.etag,
                });
                res.end(cached.body);
            } catch {
                sendJson(res, 404, { error: `${name} is not bundled`, code: "vendor-not-bundled" });
            }
            return true;
        }

        // Issue #920: on-demand panel chunks. Issue #942 adds the guide
        // chunk; issue #943 adds the compare chunk; issue #963 (round 2) adds
        // the scene and bench-panel chunks; issue #981 (round 3) adds the
        // routers chunk. Fixed allowlist of names
        // — no path walking. no-store keeps the code consistent with the
        // server process that serves the page (the eager entry is no-store too).
        const PANEL_CHUNK_NAMES = { "/panels/health.js": "health", "/panels/history.js": "history", "/panels/guide.js": "guide", "/panels/compare.js": "compare", "/panels/scene.js": "scene", "/panels/bench-panel.js": "benchPanel", "/panels/routers.js": "routers" };
        const name = PANEL_CHUNK_NAMES[url.pathname];
        if (name) {
            try {
                const source = await panelChunkSource(name);
                if (!source) {
                    sendJson(res, 404, { error: "not found", code: "not-found" });
                    return true;
                }
                res.writeHead(200, {
                    "Content-Type": "text/javascript; charset=utf-8",
                    "Cache-Control": "no-store",
                });
                res.end(source);
            } catch {
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
            }
            return true;
        }

        if (url.pathname === "/" || url.pathname === "/index.html") {
            const routing = await loadRouting();
            const catalog = applyProviderKillSwitch(await fetchCatalog({ providerLabels: routing.providerLabels }));
            const benchmarks = await fetchBenchmarks();
            // Issue #309: renderHtml resolves through the deferred renderer
            // import; doing it before writeHead means a load failure still
            // reaches the sanitized 500 instead of a truncated HTML stream.
            const renderOptions = {
                routing,
                catalog,
                catalogDiagnostics: withDegraded(catalogDiagnostics(routing, catalog)),
                benchmarks,
                effortLevels: EFFORT_LEVELS,
                subagentTypes: BUILTIN_SUBAGENT_TYPES,
                modelPolicies: MODEL_POLICIES,
                routerToken: entry.token,
                routingRevision: await routingRevision(),
                routers: await loadRouters(),
                routersRevision: await routersRevision(),
                routersUndos: await routersUndoDepth(),
                // Issue #889: last failover trail reported by routerDecide
                // (null when none yet). Part of renderOptions, so the #787
                // fingerprint invalidates the cache whenever a new decide lands.
                failoverTrail: lastFailoverTrail(),
            };
            // Issue #787: serve the root document from the in-process cache when
            // the render inputs are byte-identical to the last served state,
            // instead of re-rendering the ~250KB document and re-hashing every
            // inline <script>/<style> block on each request. The key is a
            // SHA-256 fingerprint of the exact options handed to renderHtml
            // (content-keyed, like the /vendor/ ETag): a hit guarantees the
            // inputs are unchanged, so reusing the rendered HTML and the
            // precomputed CSP hashes is safe; any change to routing, catalog,
            // benchmarks, routers, revisions or the token yields a new
            // fingerprint and a miss.
            const fingerprint = createHash("sha256")
                .update(JSON.stringify(renderOptions))
                .digest("hex");
            let cached = rootHtmlCache;
            if (!cached || cached.fingerprint !== fingerprint) {
                const rendered = await renderHtml(renderOptions);
                // Issue #464: replace 'unsafe-inline' with SHA-256 hashes of the
                // inline <script> and <style> blocks emitted by renderHtml.
                // Issue #484: fail-closed — if the hash pipeline produces no hashes
                // (e.g. regex regression after a renderer split), return a sanitized
                // 500 rather than silently falling back to 'unsafe-inline'. Failed
                // renders are never cached, so a later healthy render still serves.
                const hashes = await computeInlineHashes(rendered);
                if (!hashes.scriptHashes.length || !hashes.styleHashes.length) {
                    reportUnexpected(new Error(
                        "CSP hash computation produced empty results — refusing to serve 'unsafe-inline' (issue #484)"
                    ));
                    // Issue #688: the generic 500 also ships its stable code.
                    sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
                    return true;
                }
                cached = { fingerprint, html: rendered, scriptHashes: hashes.scriptHashes, styleHashes: hashes.styleHashes };
                rootHtmlCache = cached;
            }
            const { html, scriptHashes, styleHashes } = cached;
            const scriptSrc = "'self' " + scriptHashes.join(" ");
            const styleSrc = "'self' " + styleHashes.join(" ");
            res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                // The page embeds the per-instance router token: caching it
                // would outlive the server that minted it (issue #107). The
                // #787 cache above is process-internal only — this response
                // stays no-store and is never served as cacheable.
                "Cache-Control": "no-store",
                // frame-ancestors 'none': an external page that guesses the
                // ephemeral loopback port must not iframe the canvas and drive
                // it with the BOOT.routerToken it can read there. Inline
                // scripts/styles are pinned by SHA-256 hash (issue #464).
                "Content-Security-Policy":
                    "default-src 'self'; script-src " + scriptSrc + "; " +
                    "style-src " + styleSrc + "; img-src 'self' data: blob:; " +
                    "font-src 'self' data:; connect-src 'self'; worker-src blob: 'self'; " +
                    "object-src 'none'; frame-ancestors 'none'",
            });
            res.end(html);
            return true;
        }

        return false;
    };
}

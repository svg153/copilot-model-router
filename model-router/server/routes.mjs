// HTTP routing for the loopback server: the request handler that dispatches
// every GET/POST endpoint to its response (index, routing save/reset/
// undo, routers save/delete/undo/apply, catalog, data, defaults, vendor) and
// delegates the SSE /events stream to sse.mjs. It receives all live state and
// injected dependencies through a context object built by the entry point, so
// the same handler can be exercised in tests without the Copilot SDK runtime.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
    EFFORT_LEVELS,
    BUILTIN_SUBAGENT_TYPES,
    ClientError,
    MODEL_POLICIES,
    applyRouterPatch,
    catalogDiagnostics,
    defaultsRouting,
    deleteRouter,
    loadRouting,
    loadRouters,
    resetRouting,
    routersRevision,
    routersUndoDepth,
    routingRevision,
    saveRouter,
    saveRouting,
    undoRouting,
    undoRouters,
    withRoutingLock,
    applyProviderKillSwitch,
    isSafeRouterName,
} from "../routing.mjs";
// Issue #710: resolve the catalog OUTSIDE the routing lock's critical section
// so a slow extension catalog loader can never block concurrent writers. Same
// module instance profiles.mjs uses, so setDefaultCatalogLoader state is shared.
import { detectedCatalog } from "../routing/defaults.mjs";
import { renderHtmlLater, computeInlineHashesLater } from "./renderer-lazy.mjs";
// Issue #772: pure dry-run of POST /routers/apply (no I/O, nothing persisted).
import { buildApplyPreview } from "./apply-preview.mjs";
import { exportRoutingProfile, importRoutingProfile, exportRouterProfile, importRouterProfile, exportBulkRouterProfiles, importBulkRouterProfiles } from "./profiles.mjs";
// Issue #786: append-only routing-change history + in-memory per-router metrics.
import { createRoutingHistory } from "../persistence/history.mjs";
import {
    GENERIC_INTERNAL_ERROR,
    RATE_LIMITED_ERROR,
    REVISION_CONFLICT_ERROR,
    REQUEST_TIMEOUT_ERROR,
    REQUEST_TIMED_OUT,
    createRateLimiter,
    createRouteRateLimiter,
    rateLimitKey,
    readBody,
    sendJson,
    setRateLimitHeaders,
    tokenMatches,
} from "./http.mjs";
import { connect } from "./sse.mjs";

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

/**
 * Builds the per-request handler.
 *
 * ctx: {
 *   entry            — live registry ({ server,url,clients,token,heartbeats,boundPort })
 *   fetchCatalog, fetchBenchmarks — already bound to the live session
 *   reportUnexpected — #108 machine-local logger for unexpected failures
 *   notifyAfterPersist, withDegraded, broadcastRoutersDepth — from createPersistence
 *   requestTimeoutMs — #278 idle per-request timer (SSE exempt)
 *   scheduleTimeout — optional #586 injection point for the idle timer
 *                     scheduler; defaults to req.setTimeout (production)
 *   sseMaxConnections, sseHeartbeatMs, sseRetryMs — #163/#197 SSE tuning
 *   vendorDir        — absolute path to the bundled third-party assets
 *   rateLimiter      — optional #751 prebuilt limiter (tests inject their own
 *                      clock); otherwise one is built from `rateLimitPerMin`
 *   rateLimitPerMin  — #751 sliding-window budget for token-guarded POSTs
 *   routeRateLimiter — optional #801 prebuilt per-route limiter (tests inject
 *                      their own limits/clock); otherwise one is built from
 *                      DEFAULT_ROUTE_RATE_LIMITS
 *   routingHistory   — #786 append-only history/metrics tracker (defaults to a
 *                     private createRoutingHistory() when not injected)
 * }
 */
export function createRequestHandler(ctx) {
    const {
        entry,
        fetchCatalog,
        fetchBenchmarks,
        reportUnexpected,
        notifyAfterPersist,
        withDegraded,
        broadcastRoutersDepth,
        requestTimeoutMs,
        // Issue #586: minimal clock-injection point for the #278 idle gate.
        // Tests supply a fake scheduler so the timeout path runs without real
        // timers; the default keeps production behavior byte-identical.
        scheduleTimeout: scheduleTimeoutFn = (idleReq, ms, onTimeout) => idleReq.setTimeout(ms, onTimeout),
        sseMaxConnections,
        sseHeartbeatMs,
        sseRetryMs,
        vendorDir,
        // Issue #787: the root-document renderer is injectable (same pattern as
        // computeInlineHashes below) so tests can count renders to prove the
        // cache-hit path; production keeps the deferred renderer wrapper.
        renderHtml: renderHtmlFn = renderHtmlLater,
        computeInlineHashes: computeInlineHashesFn = computeInlineHashesLater,
        // Issue #751: sliding-window rate limit for token-guarded POSTs. Tests
        // can inject a ready limiter (own clock); production builds it here from
        // the resolved per-minute budget.
        rateLimiter,
        rateLimitPerMin,
        // Issue #801: per-route sliding-window gate for the token-free GET
        // surface. Tests can inject a ready limiter (own limits/clock);
        // production builds the default per-path budgets here.
        routeRateLimiter,
        // Issue #786: the routing history/metrics tracker. server.mjs wires the
        // production instance; tests can inject their own to assert the
        // recording contract. The default keeps a private instance so an
        // unwired ctx still works.
        routingHistory: routingHistoryArg,
    } = ctx;
    const routingHistory = routingHistoryArg ?? createRoutingHistory();
    const postRateLimiter = rateLimiter ?? createRateLimiter({ limitPerMinute: rateLimitPerMin });
    const routeRateGate = routeRateLimiter ?? createRouteRateLimiter();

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

    return async function handle(req, res) {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        // Issue #278: anti slow-client. Arm a per-request idle timer on the
        // socket. req.setTimeout fires when no bytes move for requestTimeoutMs,
        // which covers both a client that stalls while streaming the body and a
        // handler blocked on disk I/O. Issue #291: the timer is idle-only — Node
        // re-arms it on every inbound byte, so it measures the longest GAP between
        // bytes, not the total request duration. A slow-drip client (a few bytes
        // every interval smaller than requestTimeoutMs) therefore never trips the
        // 408 even if the whole body takes much longer than requestTimeoutMs to
        // arrive; that is intentional, fixed by test in request-timeout.test.mjs.
        // We answer with a sanitized 408 (no-store,
        // via sendJson) and destroy the socket so nothing keeps a handler or slot
        // alive. SSE /events is long-lived by design: it is exempt (the timer is
        // disarmed immediately in its branch below), leaving the #163 heartbeat
        // and slot limits to govern it. Once the response finishes the timer is
        // cleared so it can never sever a healthy keep-alive connection.
        const isSse = req.method === "GET" && url.pathname === "/events";
        if (!isSse && requestTimeoutMs > 0) {
            scheduleTimeoutFn(req, requestTimeoutMs, () => {
                req[REQUEST_TIMED_OUT] = true;
                if (!res.headersSent) {
                    sendJson(res, 408, { error: REQUEST_TIMEOUT_ERROR, code: "request-timeout" });
                }
                req.destroy();
            });
            res.on("finish", () => scheduleTimeoutFn(req, 0));
        }

        // DNS-rebinding guard: only answer for the loopback host we bound to.
        // Issue #745: every error reply ships a stable machine-readable code so
        // the canvas can localize it (errorCodeDetail) instead of echoing raw text.
        const host = req.headers.host ?? "";
        if (entry.boundPort && host !== `127.0.0.1:${entry.boundPort}`) {
            sendJson(res, 403, { error: "unexpected Host", code: "unexpected-host" });
            return;
        }

        // Issue #801: per-route sliding-window gate on the token-free HTTP
        // surface (the GET reads and the apply-preview dry run). Each gated
        // pathname in DEFAULT_ROUTE_RATE_LIMITS carries an independent budget
        // bucketed by client address, so hammering one route can never
        // throttle another. Exceeded -> the same sanitized 429 shape as the
        // #751 POST gate plus RateLimit-* headers; the bucket key never
        // reaches any log. Ungated paths (SSE /events, /vendor/*, 404s) and
        // every POST (already under the #751 token/IP budget below) pass
        // straight through this gate.
        if (req.method === "GET") {
            const routeDecision = routeRateGate.check(
                url.pathname,
                req.headers,
                req.socket?.remoteAddress
            );
            if (!routeDecision.allowed) {
                sendJson(
                    res,
                    429,
                    { error: RATE_LIMITED_ERROR },
                    {
                        "Retry-After": String(routeDecision.retryAfterSeconds),
                        "RateLimit-Limit": String(routeDecision.limitPerMinute),
                        "RateLimit-Remaining": String(routeDecision.remaining),
                    }
                );
                return;
            }
            // Issue #815: allowed GETs carry the same RateLimit-* pair as the
            // 429 (ungated paths report limit 0 -> no headers).
            setRateLimitHeaders(res, {
                limitPerMinute: routeDecision.limitPerMinute,
                remaining: routeDecision.remaining,
            });
        }

        // Issue #751: in-memory sliding-window rate limit on POSTs. Bucketed by
        // token (hashed) when one is supplied, else by client address, so an
        // unauthenticated flood cannot exhaust the canvas's own bucket either.
        // Issue #815: the 429 now carries the same RateLimit-* pair as the
        // per-route gate next to Retry-After, and an allowed POST ships
        // RateLimit-Limit + RateLimit-Remaining; the bucket key never reaches
        // any header or log.
        if (req.method === "POST") {
            const decision = postRateLimiter.check(
                rateLimitKey(req.headers, req.socket?.remoteAddress)
            );
            if (!decision.allowed) {
                sendJson(
                    res,
                    429,
                    { error: RATE_LIMITED_ERROR },
                    {
                        "Retry-After": String(decision.retryAfterSeconds),
                        "RateLimit-Limit": String(postRateLimiter.limitPerMinute),
                        "RateLimit-Remaining": "0",
                    }
                );
                return;
            }
            setRateLimitHeaders(res, {
                limitPerMinute: postRateLimiter.limitPerMinute,
                remaining: decision.remaining,
            });
        }

        if (req.method === "POST" && !tokenMatches(req.headers["x-router-token"], entry.token)) {
            sendJson(res, 403, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
            return;
        }

        if (isSse) {
            connect(entry, req, res, { sseMaxConnections, sseHeartbeatMs, sseRetryMs });
            return;
        }

        if (req.method === "GET" && url.pathname === "/routing") {
            sendJson(res, 200, { routing: await loadRouting(), revision: await routingRevision() });
            return;
        }

        if (req.method === "GET" && url.pathname === "/defaults") {
            sendJson(res, 200, { routing: await defaultsRouting() });
            return;
        }

        if (req.method === "GET" && url.pathname === "/catalog") {
            const routing = await loadRouting();
            const catalog = applyProviderKillSwitch(await fetchCatalog({
                refresh: url.searchParams.get("refresh") === "1",
                providerLabels: routing.providerLabels,
            }));
            sendJson(res, 200, { catalog, diagnostics: withDegraded(catalogDiagnostics(routing, catalog)) });
            return;
        }

        if (req.method === "GET" && url.pathname === "/data") {
            sendJson(
                res,
                200,
                await fetchBenchmarks({ refresh: url.searchParams.get("refresh") === "1" })
            );
            return;
        }

        // Routers endpoints (issue #68). POSTs are already token-guarded by
        // the check above; save/delete/undo carry the same optimistic
        // concurrency as routing.json, via routersRevision.
        if (req.method === "POST" && url.pathname.startsWith("/routers/")) {
            // Issue #786: the router an apply resolved to, so the catch below can
            // count an applyFail against the right bucket. "" until resolved.
            let appliedRouterName = "";
            try {
                const body = await readBody(req);
                let result;
                if (url.pathname === "/routers/save") {
                    result = await saveRouter(body, { baseRevision: body.baseRevision, originalName: body.originalName });
                } else if (url.pathname === "/routers/delete") {
                    result = await deleteRouter(body?.name, { baseRevision: body.baseRevision });
                } else if (url.pathname === "/routers/undo") {
                    result = await undoRouters();
                } else if (url.pathname === "/routers/import") {
                    // Issue #642: import a portable profile. routing.json is replaced
                    // under the cross-process lock (412 on revision conflict, same as
                    // /routing) and every router lands behind a single undo snapshot,
                    // so the whole import reverts in one /routers/undo step.
                    result = await importRoutingProfile(body, { baseRevision: body?.baseRevision });
                    const { applied, warning, warningCode } = await notifyAfterPersist({ endpoint: url.pathname, routing: result.routing, revision: result.revision });
                    result = { ...result, applied };
                    if (warning) {
                        result.warning = warning;
                        if (warningCode) result.warningCode = warningCode;
                    }
                } else if (url.pathname === "/routers/import-router") {
                    // Issue #736: import a single-router profile (strict field
                    // whitelist + pin validation against the live catalog). The
                    // write lands through saveRouter: one undo snapshot and a 412
                    // on a stale baseRevision. routing.json is untouched, so no
                    // notifyAfterPersist here — the depth broadcast below syncs
                    // other tabs like every other routers mutation.
                    result = await importRouterProfile(body, { baseRevision: body?.baseRevision });
                } else if (url.pathname === "/routers/import-bulk") {
                    // Issue #750: import a bulk profile of several routers. Every
                    // item is validated BEFORE any write (all-or-nothing on
                    // validation); a failed item surfaces a 400 carrying `items`
                    // with per-item machine codes. Writes chain through saveRouter,
                    // so baseRevision still surfaces 412 and routing.json is
                    // untouched (no notifyAfterPersist here).
                    result = await importBulkRouterProfiles(body, { baseRevision: body?.baseRevision });
                } else if (url.pathname === "/routers/apply") {
                    const all = await loadRouters();
                    const wanted = typeof body?.name === "string" ? body.name.trim() : "";
                    const router = wanted ? all.find((r) => r.name === wanted) : all[0];
                    if (!router) {
                        // Issue #690 + #688: never echo raw user input; the name is
                        // only included when it passes isSafeRouterName (shape +
                        // reserved list). Neutral wire text + stable code; the canvas
                        // localizes via errorCodeDetail.
                        sendJson(
                            res,
                            400,
                            wanted
                                ? {
                                    error: isSafeRouterName(wanted)
                                        ? `The router «${wanted}» does not exist.`
                                        : "Router not found.",
                                    code: "router-not-found",
                                }
                                : { error: "There are no routers to apply.", code: "no-routers-to-apply" },
                        );
                        return;
                    }
                    // Issue #786: from here on any throw counts as an applyFail
                    // against this router (the not-found 400 above returns first).
                    appliedRouterName = router.name;
                    const catalog = applyProviderKillSwitch(await fetchCatalog({ refresh: true }));
                    // applyRouterPatch also accepts a bare provider array (legacy
                    // loader shape); the JSDoc union keeps tsc happy either way.
                    const providers = /** @type {any} */ (catalog?.providers ?? catalog);
                    const { patch, unresolved, matched } = applyRouterPatch(router, providers);
                    // Issue #637 / #523: apply writes routing.json under the same
                    // cross-process lock as POST /routing, with the read-modify-write
                    // inside the critical section: saveRouting re-reads routing.json
                    // once the lock is held and merges the patch on top
                    // (last-write-wins within the lock), so a concurrent save can no
                    // longer lose this write silently. The apply contract is
                    // unchanged — it applies the patch and never answers 412 for
                    // conflicts; a lock timeout surfaces as the curated ClientError
                    // 400 like every other writer.
                    // Issue #710: the catalog is resolved BEFORE the lock is
                    // acquired — it feeds saveRouting's pin validation and the
                    // healed read inside the critical section, and resolving it
                    // there would hold the cross-process lock on the extension's
                    // catalog loader (real I/O). Lock order is unchanged.
                    const saveCatalog = await detectedCatalog();
                    const routing = await withRoutingLock(() => saveRouting(patch, saveCatalog));
                    const revision = await routingRevision();
                    // Issue #120: routing.json already changed, so a subagent-settings
                    // or broadcast failure degrades to a 200 carrying the new revision.
                    const { applied, warning, warningCode } = await notifyAfterPersist({ endpoint: url.pathname, routing, revision });
                    result = { routing, revision, applied, unresolved, matched };
                    if (warning) {
                        result.warning = warning;
                        if (warningCode) result.warningCode = warningCode;
                    }
                } else {
                    sendJson(res, 404, { error: "not found", code: "not-found" });
                    return;
                }
                // Issue #181: save/rename/delete/undo already carry the new depth in
                // `result.undos`; push it over SSE so other tabs sync their undo chip.
                // /routers/apply and /routers/import changed routing.json and already
                // broadcast it through notifyAfterPersist, so they are skipped here to
                // avoid a duplicate frame.
                if (url.pathname !== "/routers/apply" && url.pathname !== "/routers/import") {
                    await broadcastRoutersDepth(result?.undos);
                }
                // Issue #786: the write landed — append it to the routing history
                // (append-only, rotated) and record the per-router metrics. Only
                // successful mutations reach here; failures are counted in the
                // catch below (applyFail) and never appended to the history.
                if (url.pathname === "/routers/save") {
                    routingHistory.append({ event: "router-save", router: typeof body?.name === "string" ? body.name : "" });
                } else if (url.pathname === "/routers/delete") {
                    routingHistory.append({ event: "router-delete", router: typeof body?.name === "string" ? body.name : "" });
                    // Issue #798: the router is gone — prune its metrics bucket
                    // so the per-router map cannot retain deleted names.
                    routingHistory.forget(typeof body?.name === "string" ? body.name : "");
                } else if (url.pathname === "/routers/undo") {
                    routingHistory.append({ event: "router-undo" });
                    // Undo restores the whole folder: totals-only counter.
                    routingHistory.record("undoOk");
                } else if (url.pathname === "/routers/import") {
                    routingHistory.append({ event: "router-import" });
                    for (const imported of result?.routers ?? []) {
                        routingHistory.record("importOk", imported?.name ?? "");
                    }
                } else if (url.pathname === "/routers/import-router") {
                    routingHistory.append({ event: "router-import-router" });
                    routingHistory.record("importOk", result?.router?.name ?? "");
                } else if (url.pathname === "/routers/import-bulk") {
                    routingHistory.append({ event: "router-import-bulk" });
                    for (const item of result?.results ?? []) {
                        routingHistory.record("importOk", item?.name ?? "");
                    }
                } else if (url.pathname === "/routers/apply") {
                    routingHistory.append({ event: "router-apply", router: appliedRouterName });
                    routingHistory.record("applyOk", appliedRouterName);
                }
                sendJson(res, 200, result);
            } catch (error) {
                // Issue #786: an apply that threw after resolving its router is an
                // applyFail for that router; nothing is appended to the history
                // because routing.json never changed.
                if (url.pathname === "/routers/apply" && appliedRouterName) {
                    routingHistory.record("applyFail", appliedRouterName);
                }
                if (error && typeof error === "object" && error.status === 412) {
                    // Issue #682: ship the stable code too, same as the #666 400
                    // bodies, so the canvas maps "revision-conflict" to localized text.
                    // Issue #703: the wire text is the fixed neutral constant — never
                    // the raw error message — so no language-specific text (e.g. the
                    // persistence layer's historical Spanish message) leaks here.
                    sendJson(res, 412, {
                        error: REVISION_CONFLICT_ERROR,
                        code: "revision-conflict",
                        conflict: true,
                        routers: error.routers ?? [],
                        revision: error.revision ?? "",
                    });
                    return;
                }
                // Issue #108: only curated ClientError messages reach the client.
                                        // Issue #666: ship the stable code too so the canvas can localize.
                if (error instanceof ClientError) {
                    // Issue #750: a bulk-import validation failure also carries a
                    // per-item `items` array (index, safe name, machine code,
                    // curated error) so the canvas can report item by item.
                    const payload = error.code ? { error: error.message, code: error.code } : { error: error.message };
                    if (Array.isArray(error.items)) payload.items = error.items;
                    sendJson(res, 400, payload);
                    return;
                }
                reportUnexpected(error);
                // Issue #688: the generic 500 also ships its stable code.
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
            }
            return;
        }

        if (req.method === "GET" && url.pathname === "/routers/export") {
            // Issue #642: portable profile export — routing config + router
            // definitions, sanitized so no secret ever leaves the machine.
            sendJson(res, 200, await exportRoutingProfile());
            return;
        }

        if (req.method === "GET" && url.pathname === "/routers/export-router") {
            // Issue #736: export a single router as a portable JSON profile —
            // strict field whitelist, sanitized so no secret ever leaves the
            // machine. Unknown or missing routers are curated 400s, never 500s.
            const wanted = url.searchParams.get("name") ?? "";
            try {
                sendJson(res, 200, await exportRouterProfile(wanted));
            } catch (error) {
                if (error instanceof ClientError) {
                    sendJson(res, 400, error.code ? { error: error.message, code: error.code } : { error: error.message });
                    return;
                }
                reportUnexpected(error);
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
            }
            return;
        }

        if (req.method === "GET" && url.pathname === "/routers/export-bulk") {
            // Issue #750: export the selected routers as one portable bulk JSON
            // profile — same strict whitelist, sanitized so no secret ever leaves
            // the machine. Unknown/missing routers and empty selections are
            // curated 400s, never 500s.
            const wanted = url.searchParams.getAll("name");
            try {
                sendJson(res, 200, await exportBulkRouterProfiles(wanted));
            } catch (error) {
                if (error instanceof ClientError) {
                    sendJson(res, 400, error.code ? { error: error.message, code: error.code } : { error: error.message });
                    return;
                }
                reportUnexpected(error);
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
            }
            return;
        }

        if (req.method === "GET" && url.pathname === "/routers") {
            // `undos` is the depth of the snapshot stack: how many times /routers/undo
            // can still walk the history back (issue #166).
            sendJson(res, 200, {
                routers: await loadRouters(),
                revision: await routersRevision(),
                undos: await routersUndoDepth(),
            });
            return;
        }

        if (req.method === "GET" && url.pathname === "/routers/metrics") {
            // Issue #786: read-only snapshot of the append-only routing history
            // and the in-memory per-router metrics. Unlike the other token-free
            // GETs (/routing, /routers, …) this one is token-guarded per spec:
            // a missing/invalid X-Router-Token is a 401 (the POST guard above
            // only covers POSTs), and the snapshot leaves no cacheable trace
            // (sendJson adds no-store like every dynamic reply).
            if (!tokenMatches(req.headers["x-router-token"], entry.token)) {
                sendJson(res, 401, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
                return;
            }
            sendJson(res, 200, routingHistory.snapshot());
            return;
        }

        if (req.method === "GET" && url.pathname === "/routers/apply-preview") {
            // Issue #772: dry-run of POST /routers/apply. Same pure pipeline the
            // apply path runs (applyRouterPatch + the validation/merge/
            // normalization saveRouting would compose), but strictly read-only:
            // no lock, no snapshot, no backup — routing.json is never touched.
            try {
                const all = await loadRouters();
                const wanted = (url.searchParams.get("name") ?? "").trim();
                const router = wanted ? all.find((r) => r.name === wanted) : all[0];
                if (!router) {
                    // Issue #690 + #688: never echo raw user input; the name is
                    // only included when it passes isSafeRouterName (shape +
                    // reserved list). Unlike the POST path's 400, the issue
                    // specifies 404 for a named router that does not exist; an
                    // empty registry stays a 400 like the POST path's.
                    sendJson(
                        res,
                        wanted ? 404 : 400,
                        wanted
                            ? {
                                error: isSafeRouterName(wanted)
                                    ? `The router «${wanted}» does not exist.`
                                    : "Router not found.",
                                code: "router-not-found",
                            }
                            : { error: "There are no routers to apply.", code: "no-routers-to-apply" },
                    );
                    return;
                }
                // GET is read-only, so the catalog is fetched WITHOUT refresh
                // (POST apply forces a refresh before writing; a preview must
                // not perturb extension state).
                const catalog = applyProviderKillSwitch(await fetchCatalog({ refresh: false }));
                // applyRouterPatch also accepts a bare provider array (legacy
                // loader shape); the JSDoc union keeps tsc happy either way.
                const providers = /** @type {any} */ (catalog?.providers ?? catalog);
                // Fidelity with the POST path (#710): validation and healing use
                // the same detectedCatalog() snapshot saveRouting receives.
                const saveCatalog = await detectedCatalog();
                const current = await loadRouting(saveCatalog);
                sendJson(res, 200, buildApplyPreview(router, providers, current, saveCatalog));
            } catch (error) {
                if (error instanceof ClientError) {
                    sendJson(res, 400, error.code ? { error: error.message, code: error.code } : { error: error.message });
                    return;
                }
                reportUnexpected(error);
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
            }
            return;
        }

        if (
            req.method === "POST" &&
            (url.pathname === "/routing" || url.pathname === "/reset" || url.pathname === "/undo")
        ) {
            try {
                const body = url.pathname === "/undo" ? {} : await readBody(req);
                // Optimistic concurrency: a canvas that knew the file when it
                // opened sends that fingerprint back. If the disk moved on
                // (another window saved), refuse instead of overwriting blind.
                // Issue #523: the whole read-then-write window — revision check plus
                // write — now runs inside withRoutingLock, an atomic cross-process
                // lock file (persistence/routing-lock.mjs). Every canvas instance
                // shares the artifacts directory, so the lock serialises the window
                // across processes and the 412 becomes reliable cross-process, not
                // just the best-effort it was under the #182 in-process mutex. The
                // HTTP contract (412 body, no-store headers) is unchanged.
                let replied = false;
                let routing;
                // Issue #710: resolve the catalog once, outside the critical
                // section, and hand it to every routing call under the lock.
                // The catalog only feeds pin validation and healing normalisation;
                // a stale snapshot cannot corrupt the write, and the previous
                // behaviour (resolve inside the lock) blocked concurrent writers
                // on the extension's catalog loader.
                const catalog = await detectedCatalog();
                await withRoutingLock(async () => {
                    const baseRevision = typeof body?.baseRevision === "string" ? body.baseRevision : "";
                    if (baseRevision) {
                        const current = await routingRevision();
                        if (current !== baseRevision) {
                            // Issue #537: the withRoutingLock window (#523/#534) makes
                            // this verdict reliable cross-process, so the message drops
                            // the old "best-effort" caveat and asks the client to
                            // reload and retry. No internals, same HTTP contract.
                            // Issue #682: same stable code as the #666 400 bodies so
                            // the renderer's errorCodeDetail can localize this message.
                            // Issue #688: neutral wire text, localized by the code.
                            // Issue #703: same shared constant as the /routers/* 412s.
                            sendJson(res, 412, {
                                error: REVISION_CONFLICT_ERROR,
                                code: "revision-conflict",
                                conflict: true,
                                routing: await loadRouting(catalog),
                                revision: current,
                            });
                            replied = true;
                            return;
                        }
                    }
                    if (url.pathname === "/undo") {
                        routing = await undoRouting(catalog);
                    } else if (url.pathname === "/reset") {
                        routing = await resetRouting(catalog);
                    } else {
                        const { baseRevision: _base, ...patch } = body;
                        routing = await saveRouting(patch, catalog);
                    }
                });
                if (replied) return;
                // Issue #120: the write already landed on disk. Compute the new
                // revision, then run the notification steps; a subagent-settings
                // or broadcast failure degrades to a 200 that still carries the
                // fresh revision, so the canvas never retries against a stale one.
                const revision = await routingRevision();
                const { applied, warning, warningCode } = await notifyAfterPersist({ endpoint: url.pathname, routing, revision });
                const payload = { routing, revision, applied };
                if (warning) {
                    payload.warning = warning;
                    if (warningCode) payload.warningCode = warningCode;
                }
                sendJson(res, 200, payload);
                // Issue #786: routing.json changed — append the mutation to the
                // append-only history (metrics stay routers-scoped, per spec).
                routingHistory.append({
                    event: url.pathname === "/undo" ? "routing-undo"
                        : url.pathname === "/reset" ? "routing-reset"
                        : "routing-save",
                });
            } catch (error) {
                // Issue #108: only curated ClientError messages reach the client.
                                // Issue #666: ship the stable code too so the canvas can localize.
                if (error instanceof ClientError) {
                                    sendJson(res, 400, error.code ? { error: error.message, code: error.code } : { error: error.message });
                    return;
                }
                reportUnexpected(error);
                // Issue #688: the generic 500 also ships its stable code.
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
            }
            return;
        }

        if (req.method === "GET" && url.pathname.startsWith("/vendor/")) {
            const name = url.pathname.slice("/vendor/".length);
            // Basename only, .js only: never let a request walk out of vendor/.
            if (!/^[A-Za-z0-9._-]+\.js$/.test(name) || name.includes("..")) {
                sendJson(res, 404, { error: "not found", code: "not-found" });
                return;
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
                    return;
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
            return;
        }

        if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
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
                const rendered = await renderHtmlFn(renderOptions);
                // Issue #464: replace 'unsafe-inline' with SHA-256 hashes of the
                // inline <script> and <style> blocks emitted by renderHtml.
                // Issue #484: fail-closed — if the hash pipeline produces no hashes
                // (e.g. regex regression after a renderer split), return a sanitized
                // 500 rather than silently falling back to 'unsafe-inline'. Failed
                // renders are never cached, so a later healthy render still serves.
                const hashes = await computeInlineHashesFn(rendered);
                if (!hashes.scriptHashes.length || !hashes.styleHashes.length) {
                    reportUnexpected(new Error(
                        "CSP hash computation produced empty results — refusing to serve 'unsafe-inline' (issue #484)"
                    ));
                    // Issue #688: the generic 500 also ships its stable code.
                    sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
                    return;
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
            return;
        }

        // Issue #745: the catch-all route miss also ships its stable code.
        sendJson(res, 404, { error: "not found", code: "not-found" });
    };
}

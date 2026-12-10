// HTTP entry point: createRequestHandler(ctx) builds the request router
// around a server context. Issue #842 decomposed the ~840-line monolith:
// this file is now a thin aggregator that resolves ctx defaults, builds the
// per-request guard chain, and dispatches to the domain route factories in
// server/routes/ — dispatch order is preserved exactly (guards → SSE →
// routing → catalog → routers writes → routers reads → routing writes →
// vendor/root → 404). The ctx keys destructured below are a contract with
// scripts/bench-server.mjs, verified by test/bench-ctx-contract.test.mjs.

import { createRateLimiter, createRouteRateLimiter, sendJson } from "./http.mjs";
import { createRoutingHistory } from "../persistence/history.mjs";
// Static import: keeps the renderer (~250KB) off the boot path — the module
// body does no work, it only exports the two deferred wrappers (issue #309).
import { renderHtmlLater, computeInlineHashesLater } from "./renderer-lazy.mjs";
import { createGuards } from "./routes/guards.mjs";
import { createEventsHandler } from "./routes/events.mjs";
import { createRoutingRoutes } from "./routes/routing.mjs";
import { createRoutingImportRoutes } from "./routes/routing-import.mjs";
import { createCatalogRoutes } from "./routes/catalog.mjs";
import { createRoutersRoutes } from "./routes/routers.mjs";
import { createRoutersReadRoutes } from "./routes/routers-read.mjs";
import { createMetaRoutes } from "./routes/meta.mjs";
// Issue #918: observability counters (429 tally) + GET /diagnostics route.
import { createDiagnostics } from "./diagnostics.mjs";
import { createDiagnosticsRoutes } from "./routes/diagnostics.mjs";
// Issue #943: token-guarded GET /compare/models (catalog + #919 latency probe).
import { createCompareRoutes } from "./routes/compare.mjs";

/**
 * @param {object} ctx
 * @param {{ port: number, url: string, token: string, pid: number }} ctx.entry
 *   The entry recorded in entry.json — advertised by GET /entry and used as
 *   the per-process bearer token for state-mutating POSTs.
 * @param {() => Promise<object>} ctx.fetchCatalog
 *   Provider-agnostic catalog fetch (the catalog.mjs adapter in production).
 * @param {() => Promise<object>} ctx.fetchBenchmarks
 *   Returns { generatedAt, benchmarks } from benchmarks.json.
 * @param {(error: Error, context?: Record<string, unknown>) => void} ctx.reportUnexpected
 *   Server-side logger for unanticipated errors (500 paths). Production wires
 *   console.error; callers may inject a no-op or a recording sink.
 * @param {() => Promise<void>} [ctx.notifyAfterPersist]
 *   Fire-and-forget post-write hook (notify.mjs in production). Omitted in
 *   tests; every persist endpoint awaits this before responding.
 * @param {number} [ctx.requestTimeoutMs]
 *   Per-request idle timeout.
 * @param {number} [ctx.sseMaxConnections=20]
 * @param {number} [ctx.sseHeartbeatMs=15000]
 * @param {number} [ctx.sseRetryMs=3000]
 * @param {(html: string) => string} [ctx.renderHtml]
 *   Renderer for the root page (renderer-lazy.mjs wrappers by default).
 * @param {(html: string) => Promise<{ scriptHashes: string[], styleHashes: string[] }>} [ctx.computeInlineHashes]
 *   CSP hash extraction for the root page (issue #464).
 * @param {string} [ctx.vendorDir]
 *   Directory served under /vendor/ (the bundled extension/vendor dir).
 * @param {{ check: (key: string) => { allowed: boolean, retryAfterMs: number } }} [ctx.rateLimiter]
 *   Per-minute POST limiter; built from ctx.rateLimitPerMin when omitted.
 * @param {number} [ctx.rateLimitPerMin]
 *   Requests per minute allowed per client across mutating POST routes.
 * @param {{ allow: (pathname: string) => { allowed: boolean, retryAfterMs: number } }} [ctx.routeRateLimiter]
 *   Per-route burst limiter for GET routes; built when omitted.
 * @param {object} [ctx.routingHistory]
 *   Routing change history (history.mjs store); created when omitted.
 * @param {{ record: (sample: object) => void, snapshot: () => object[], size: () => number, restore: () => Promise<number>, flush: () => Promise<void> }} [ctx.latencyHistory]
 *   Issue #961: persisted latency-probe sample ring backing the /compare/models
 *   trend column; tests can inject their own, unwired ctxs keep an empty ring.
 * @param {(depth: number) => void} [ctx.broadcastRoutersDepth]
 *   Broadcast hook for the routers undo depth (issue #786).
 * @param {(idleReq: { setTimeout: (ms: number, cb: () => void) => void }, ms: number, onTimeout: () => void) => void} [ctx.scheduleTimeout]
 *   Clock-injection point for the #278 idle gate (issue #586).
 * @param {(diagnostics: object) => object} [ctx.withDegraded]
 *   Diagnostic enrichment hook (issue #450).
 * @param {{ recordRateLimited: (pathname: string, gate: "route" | "post") => void, counters: () => object, reset: () => void }} [ctx.diagnostics]
 *   Issue #918: 429 tally backing GET /diagnostics (createDiagnostics());
 *   tests can inject their own, production keeps a private instance.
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
        // Issue #961: the persisted latency-probe sample ring backing the
        // /compare/models trend column. server.mjs wires the production
        // instance; tests can inject their own. Unwired ctxs keep an empty
        // ring (trend stays null) — same pattern as diagnostics above.
        latencyHistory,
        // Issue #918: observability tally; a private instance keeps an
        // unwired ctx working (same pattern as routingHistory above).
        diagnostics: diagnosticsArg,
    } = ctx;
    const routingHistory = routingHistoryArg ?? createRoutingHistory();
    const diagnostics = diagnosticsArg ?? createDiagnostics();
    const postRateLimiter = rateLimiter ?? createRateLimiter({ limitPerMinute: rateLimitPerMin });
    const routeRateGate = routeRateLimiter ?? createRouteRateLimiter();

    const guards = createGuards({ entry, requestTimeoutMs, scheduleTimeout: scheduleTimeoutFn, postRateLimiter, routeRateGate, diagnostics });
    const eventsHandler = createEventsHandler({ entry, sseMaxConnections, sseHeartbeatMs, sseRetryMs });

    // Dispatch order preserved from the pre-#842 monolith. The domain path
    // sets are disjoint, so the order between route factories never changes
    // behavior; guards and SSE run first, the 404 catch-all last.
    const routes = [
        createRoutingRoutes({ notifyAfterPersist, routingHistory, reportUnexpected }),
        // Issue #916: POST /routing/import (dry-run preview + validated apply).
        createRoutingImportRoutes({ notifyAfterPersist, routingHistory, reportUnexpected }),
        createCatalogRoutes({ fetchCatalog, fetchBenchmarks, withDegraded }),
        createRoutersRoutes({ fetchCatalog, notifyAfterPersist, broadcastRoutersDepth, routingHistory, reportUnexpected }),
        createRoutersReadRoutes({ entry, fetchCatalog, routingHistory, reportUnexpected }),
        // Issue #918: token-guarded GET /diagnostics (429 counters, cache
        // hit ratio, failover-trail store size). Disjoint path, so its slot in
        // the table never affects other routes.
        createDiagnosticsRoutes({ entry, diagnostics, reportUnexpected }),
        // Issue #943: token-guarded GET /compare/models (cost/latency
        // comparator over the catalog + the #919 latency-probe snapshot).
        // Disjoint path, so its slot never affects other routes.
        createCompareRoutes({ entry, fetchCatalog, reportUnexpected, latencyHistory }),
        createMetaRoutes({ entry, fetchCatalog, fetchBenchmarks, withDegraded, reportUnexpected, vendorDir, renderHtml: renderHtmlFn, computeInlineHashes: computeInlineHashesFn }),
    ];

    return async function handle(req, res) {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        // Issue #507/#163: the SSE stream keeps the original dispatch point —
        // after the guards, before the route table.
        const isSse = req.method === "GET" && url.pathname === "/events";

        // Request guards first: idle timer (#278, SSE exempt), Host guard
        // (#745), GET route-rate gate (#801), POST rate gate (#751) and POST
        // token check. Returns true when the request was already answered.
        if (guards(req, res, url, isSse)) return;

        if (isSse) {
            eventsHandler(req, res, url);
            return;
        }

        // Every domain factory returns true when it handled the request; the
        // 404 catch-all closes the table exactly like the monolith did.
        for (const route of routes) {
            if (await route(req, res, url)) return;
        }

        sendJson(res, 404, { error: "not found", code: "not-found" });
    };
}

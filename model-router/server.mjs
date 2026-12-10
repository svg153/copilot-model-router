// Loopback HTTP server for the Model Router canvas — entry point.
//
// Split out of extension.mjs so the request handler can be exercised in tests
// without the Copilot SDK runtime: everything that needs the live session
// (catalog fetch, benchmark fetch, subagent settings push) is injected as an
// already-bound dependency. The request handling itself lives in server/*:
//   server/http.mjs         — response/token/body primitives + log sanitization
//   server/sse.mjs          — SSE broadcast, heartbeat, /events connect handler
//   server/persistence.mjs  — post-persist degraded notification flow
//   server/routes.mjs       — the GET/POST route dispatcher
//   server/profile.mjs      — opt-in startup profiling (#309)
//   server/renderer-lazy.mjs — deferred renderer import for "/" (#309)
// This module only mints the per-instance secret, wires those pieces together,
// arms the connection limits, runs the startup reconcile hook and listens.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reconcileRouters } from "./routing.mjs";
import {
    GENERIC_INTERNAL_ERROR,
    REQUEST_TIMED_OUT,
    debugStacksEnabled,
    formatErrorForLog,
    redactToken,
    resolveRateLimitPerMin,
    scrubPaths,
    sendJson,
} from "./server/http.mjs";
import { SSE_HEARTBEAT_MS, SSE_MAX_CONNECTIONS, SSE_RETRY_MS } from "./server/sse.mjs";
import { createPersistence } from "./server/persistence.mjs";
// Issue #786: append-only routing history + per-router metrics tracker.
// Issue #898: disk-backed decision history — the same bounded tracker as
// #786 plus atomic persistence (routing-history.json) that survives restarts.
import { createPersistentRoutingHistory } from "./persistence/history-store.mjs";
// Issue #961: disk-backed latency-probe sample history — feeds the trend
// column of GET /compare/models and survives restarts via latency-history.json.
import { createLatencyHistoryStore } from "./persistence/latency-history-store.mjs";
import { setLatencyHistorySink } from "./failover-trail-store.mjs";
import { createRequestHandler } from "./server/routes.mjs";
import { computeInlineHashesLater } from "./server/renderer-lazy.mjs";
import { createStartupProfiler } from "./server/profile.mjs";

// Issue #278: anti slow-client. The loopback server had zero timeout handling:
// a stalled client could hold a connection (and, worse, an in-flight handler
// awaiting disk I/O) open indefinitely. Defaults below; overridable through
// startServer deps (tests, future tuning) without touching the no-CORS /
// no-store contract.
//   - requestTimeoutMs arms a per-request socket idle timer (req.setTimeout):
//     it covers both a client that stops streaming the request body and a
//     handler blocked on I/O, and answers with a sanitized 408 (no internals).
//     IMPORTANT (issue #291): req.setTimeout is idle-only — the countdown is
//     re-armed on every inbound byte, so it bounds inactivity, not total request
//     time. A client that slow-drips bytes with each gap kept below the threshold
//     is never timed out (see the inline note in routes.mjs `handle`). That is an
//     accepted design trade-off (review #278 round 13), not a bug: a drip that
//     stays under the idle window is indistinguishable from a legitimately
//     slow-but-active client, and the same property is what lets long SSE streams
//     survive.
//   - SSE /events is long-lived by design, so it opts out of the request timer
//     (the #163 heartbeat + slot limits already govern it).
//   - headersTimeoutMs / keepAliveTimeoutMs protect the raw connection phases
//     that run before a request handler exists (slow headers, idle keep-alive).
//   - server.requestTimeout is left disabled (0): req.setTimeout gives us the
//     controlled, sanitized 408 response instead of Node's bare one.
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;

const HERE = dirname(fileURLToPath(import.meta.url));

/** Bundled third-party assets (three.js), served to the 3D tab. See vendor/README.md. */
const VENDOR_DIR = join(HERE, "vendor");

// Re-exported so existing consumers (extension.mjs and the error-log tests) keep
// importing the machine-local log sanitizers from this module unchanged (#294).
export { debugStacksEnabled, formatErrorForLog, redactToken, scrubPaths };

/**
 * Boot a loopback server on an ephemeral port.
 *
 * deps: { fetchCatalog, fetchBenchmarks, applySubagentSettings, logError, broadcast,
 *         sseMaxConnections, sseHeartbeatMs, sseRetryMs, reconcileRouters,
 *         requestTimeoutMs, headersTimeoutMs, keepAliveTimeoutMs,
 *         rateLimitPerMin, rateLimiter, routeRateLimiter } —
 * the first three already bound to the live session by extension.mjs;
 * logError (issue #108) receives the detail of unexpected request failures
 *   that are deliberately hidden from the HTTP client; the sse* overrides
 *   (issue #163) tune the /events hardening and default to the production
 *   policy documented in the README; reconcileRouters (issue #178) is the
 *   rename-recovery hook run before the server can serve a single routers
 *   read, overridable so tests can simulate a failing recovery; the *TimeoutMs
 *   overrides (issue #278) tune the anti slow-client limits for tests;
 *   rateLimitPerMin (issue #751) overrides the sliding-window POST budget
 *   (default: ROUTER_RATE_LIMIT_PER_MIN env var, else 300/minute);
 *   rateLimiter (issue #766) injects a prebuilt limiter (own window/clock) so
 *   e2e and tests can exercise the 429 contract with a short window;
 *   routeRateLimiter (issue #801) injects a prebuilt per-route limiter (own
 *   limits/window/clock) so e2e and tests can exercise the per-route 429
 *   contract; production builds it from DEFAULT_ROUTE_RATE_LIMITS.
 */
export async function startServer(deps) {
    // Issue #309: opt-in boot-stage timings (COPILOT_ROUTER_PROFILE_STARTUP=1).
    // No-ops unless the flag is set when this call starts, so the production
    // boot path pays nothing but a falsy check.
    const profiler = createStartupProfiler();
    profiler.mark("startServer");
    const {
        fetchCatalog,
        fetchBenchmarks,
        applySubagentSettings,
        logError,
        broadcast,
        sseMaxConnections = SSE_MAX_CONNECTIONS,
        sseHeartbeatMs = SSE_HEARTBEAT_MS,
        sseRetryMs = SSE_RETRY_MS,
        requestTimeoutMs = REQUEST_TIMEOUT_MS,
        headersTimeoutMs = HEADERS_TIMEOUT_MS,
        keepAliveTimeoutMs = KEEP_ALIVE_TIMEOUT_MS,
        reconcileRouters: reconcile = reconcileRouters,
    } = deps;
    // Issue #163: heartbeats is the per-response interval registry backing the
    // connection slots; it lives on the entry so tests can assert that closing
    // a stream leaves no timer behind. boundPort gates the DNS-rebinding Host
    // check once the socket is listening.
    const entry = { server: null, url: "", clients: new Set(), token: "", heartbeats: new Map(), boundPort: 0 };
    // Per-instance secret handed to the canvas only through the rendered HTML.
    // Mutations must echo it back, so other local processes or rebound DNS
    // names cannot rewrite the routing policy. No Access-Control-Allow-Origin
    // header is ever sent: cross-origin pages cannot read or touch this server.
    entry.token = randomBytes(16).toString("hex");
    profiler.mark("token-minted");
    let firstRequestProfiled = false;

    /**
     * Issue #108: unexpected failures go out as a generic 500; the detail
     * reaches only the extension channel, which is machine-local, and is
     * truncated to name + message with paths scrubbed by default (issue
     * #144) — MODEL_ROUTER_DEBUG_STACK=1 opts back into the full stack.
     * Without an injected logger (tests, early boot) it falls back to stderr
     * so nothing is silently swallowed.
     */
    function reportUnexpected(error) {
        try {
            if (typeof logError === "function") {
                const pending = logError(error);
                if (pending && typeof pending.catch === "function") pending.catch(() => {});
                return;
            }
            console.error("model-router: unexpected request error:", formatErrorForLog(error));
        } catch {
            /* logging must never break the reply */
        }
    }

    const persistence = createPersistence({ entry, reportUnexpected, broadcast, applySubagentSettings });
    // Issue #786: one bounded history/metrics tracker per server instance,
    // served read-only by GET /routers/metrics. Issue #898: the log is
    // persisted to routing-history.json (capped, atomic) and restored here so
    // it survives restarts; a corrupt file degrades to an empty log.
    const routingHistory = createPersistentRoutingHistory();
    await routingHistory.restore();
    // Issue #961: latency-probe sample ring persisted to latency-history.json
    // (capped, atomic) — restored here so the samples survive restarts and the
    // comparator can show a real trend; a corrupt file degrades to an empty
    // ring. recordLatencySnapshot() feeds the store through the sink seam, so
    // the probe module itself stays pure in-memory (#919 contract).
    const latencyHistory = createLatencyHistoryStore();
    await latencyHistory.restore();
    setLatencyHistorySink((entries) => {
        latencyHistory.record(entries);
    });
    const handle = createRequestHandler({
        entry,
        fetchCatalog,
        fetchBenchmarks,
        reportUnexpected,
        notifyAfterPersist: persistence.notifyAfterPersist,
        withDegraded: persistence.withDegraded,
        broadcastRoutersDepth: persistence.broadcastRoutersDepth,
        routingHistory,
        latencyHistory,
        requestTimeoutMs,
        // Issue #751: sliding-window budget for token-guarded POSTs.
        rateLimitPerMin: resolveRateLimitPerMin(deps.rateLimitPerMin),
        // Issue #766: optional prebuilt limiter (routes.mjs falls back to one
        // built from rateLimitPerMin when this is undefined).
        rateLimiter: deps.rateLimiter,
        // Issue #801: optional prebuilt per-route limiter (routes.mjs falls
        // back to DEFAULT_ROUTE_RATE_LIMITS when this is undefined).
        routeRateLimiter: deps.routeRateLimiter,
        sseMaxConnections,
        sseHeartbeatMs,
        sseRetryMs,
        vendorDir: VENDOR_DIR,
        computeInlineHashes: computeInlineHashesLater,
    });
    profiler.mark("handler-wired");

    // Issue #108: a rejection that escapes `handle` used to crash the server
    // through an unhandled rejection (and could leak internals). It now always
    // replies with the sanitized generic 500.
    const server = createServer((req, res) => {
        // Issue #309: anchors the listen()→first-request interval for the
        // profiling script; the guard keeps the hot path free when profiling
        // is off or after the first hit.
        if (profiler.enabled && !firstRequestProfiled) {
            firstRequestProfiled = true;
            profiler.mark("first-request");
        }
        handle(req, res).catch((error) => {
            // Issue #278: a timed-out request destroys its socket, which can make
            // the in-flight handler reject with an abort/ECONNRESET-style error.
            // That is expected: the client is already gone, so there is nothing to
            // write and it must not be reported as an unexpected server failure.
            if (req[REQUEST_TIMED_OUT]) return;
            reportUnexpected(error);
            if (res.headersSent) {
                res.end();
                return;
            }
            sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
        });
    });

    // Issue #278: connection-level timeouts cover the phases that run before a
    // request handler exists. headersTimeout severs a client that stalls while
    // sending the request line/headers; keepAliveTimeout reaps idle pooled
    // connections between requests. server.requestTimeout is deliberately left
    // disabled — the per-request req.setTimeout in `handle` produces the
    // sanitized 408 instead, and SSE streams stay exempt from it.
    // Issue #291: server.requestTimeout is Node's TOTAL-time timer, which would
    // kill any request whose whole body exceeds the limit even while bytes keep
    // flowing (long SSE streams and legitimately slow-but-active clients). We
    // want idle-only semantics, so it is set to 0 (disabled) and the inactivity
    // budget is enforced solely by req.setTimeout above. Consequence by design: a
    // slow-drip client that never goes quiet for requestTimeoutMs is not aborted.
    server.requestTimeout = 0;
    server.headersTimeout = headersTimeoutMs;
    server.keepAliveTimeout = keepAliveTimeoutMs;
    profiler.mark("server-configured");

    // Issue #163 (3): teardown belt — any heartbeat still registered when the
    // server closes is cleared, so shutdown cannot leave intervals running.
    server.on("close", () => {
        for (const timer of entry.heartbeats.values()) clearInterval(timer);
        entry.heartbeats.clear();
    });

    // Issue #178: startup hook for rename recovery. A crash between staging the
    // new content and moving it left the routers directory inconsistent (new
    // bytes under the OLD name plus an orphan ".rename-*" marker) until some
    // later mutation happened to reconcile it — and a user who never edits a
    // router again never sees the correction. Every boot now converges the
    // directory here, before the first routers read can be served. Recovery
    // takes the same serialisation lock as the mutations, so a concurrent
    // writer cannot interleave. A failing reconcile must not take the canvas
    // down: the detail goes to the machine-local log (#108/#144) and the next
    // mutation reconciles again.
    try {
        await reconcile();
    } catch (error) {
        reportUnexpected(error);
    }
    profiler.mark("reconciled");

    await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    profiler.mark("listening");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    entry.boundPort = port;
    entry.server = server;
    entry.url = `http://127.0.0.1:${port}/`;
    return entry;
}

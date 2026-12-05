// Loopback HTTP server for the Model Router canvas.
//
// Split out of extension.mjs so the request handler can be exercised in tests
// without the Copilot SDK runtime: everything that needs the live session
// (catalog fetch, benchmark fetch, subagent settings push) is injected as an
// already-bound dependency.

import { createServer } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
    reconcileRouters,
    resetRouting,
    routersRevision,
    routersUndoDepth,
    routingRevision,
    saveRouter,
    saveRouting,
    undoRouting,
    undoRouters,
} from "./routing.mjs";
import { renderHtml } from "./renderer/index.mjs";

const MAX_BODY_BYTES = 256 * 1024;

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
//     is never timed out (see the inline note in `handle`). That is an accepted
//     design trade-off (review #278 round 13), not a bug: a drip that stays under
//     the idle window is indistinguishable from a legitimately slow-but-active
//     client, and the same property is what lets long SSE streams survive.
//   - SSE /events is long-lived by design, so it opts out of the request timer
//     (the #163 heartbeat + slot limits already govern it).
//   - headersTimeoutMs / keepAliveTimeoutMs protect the raw connection phases
//     that run before a request handler exists (slow headers, idle keep-alive).
//   - server.requestTimeout is left disabled (0): req.setTimeout gives us the
//     controlled, sanitized 408 response instead of Node's bare one.
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 60_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;

// Issue #163: SSE hardening. /events was an unauthenticated, never-ending
// stream with no admission control and no keep-alive: any local process could
// pin open sockets indefinitely, idle proxies could sever live streams, and an
// EventSource dropped by the limit or a restart would reconnect instantly,
// hammering the loopback server.
// Defaults below; each is overridable through startServer deps (tests, future
// tuning) without touching the no-CORS / no-store contract.
// Issue #197: that admission control was useless while GET /events stayed
// token-free — any loopback process could occupy all SSE slots and leave the
// canvas with a permanent 503. The stream now demands the same per-instance
// token as the POST mutations, carried as a ?token= query param because
// EventSource cannot send custom headers. Unauthenticated requests are refused
// BEFORE a slot is taken, so an attacker can no longer exhaust the pool.
const SSE_MAX_CONNECTIONS = 4;
// Comment frames ("heartbeat") keep intermediaries alive; SSE clients ignore
// lines starting with ':'.
const SSE_HEARTBEAT_MS = 20_000;
// Reconnect hint emitted as an SSE `retry:` frame on a *successfully opened*
// stream (the browser EventSource honours it): a normal drop (restart, proxy
// blip) reconnects after a few seconds instead of instantly.
// Issue #177: an over-limit /events reply is now a clean 503, NOT an event
// stream. Per the EventSource spec any non-200 status is fatal — the source
// goes CLOSED, the body is never parsed and there is no automatic reconnect —
// so the old "429 + retry: 30000" frame was misleading: a rejected tab (bare
// `new EventSource("/events")`, no onerror) stayed dead forever. Backoff now
// lives entirely in the client (client-actions.mjs): exponential with a ~60s
// cap, reset on a successful open. The server just signals "try again later".
const SSE_RETRY_MS = 3_000;

// Issue #108: raw Node/SDK errors (absolute paths, env-dependent text, stack
// frames) must never reach the canvas JSON. Anything outside the closed set of
// ClientError messages gets this generic reply, and only the extension log
// channel receives the detail.
const GENERIC_INTERNAL_ERROR = "Error interno del servidor. Revisa el registro de la extensión.";

// Issue #278: sanitized 408 reply for a request that stalled past the idle
// timeout. Generic, no internal detail (no path, no timer value semantics).
const REQUEST_TIMEOUT_ERROR = "Tiempo de espera de la solicitud agotado.";

// Marks a request whose socket was destroyed by the idle timeout, so the
// handler's resulting rejection is recognised as an expected disconnect rather
// than reported as an unexpected server failure.
const REQUEST_TIMED_OUT = Symbol("requestTimedOut");

const HERE = dirname(fileURLToPath(import.meta.url));

/** Bundled third-party assets (three.js), served to the 3D tab. See vendor/README.md. */
const VENDOR_DIR = join(HERE, "vendor");

// Issue #107: every dynamic response carries no-store so routing data (model
// pins, provider labels, benchmarks) never persists in the webview's disk
// cache, an intermediate cache or a Service Worker. Plain state-read GETs
// (/routing, /routers, /catalog, /data, /defaults) stay token-free: the
// unauthenticated HTML page already embeds BOOT.routerToken, so a GET token
// check would not raise the bar against a local process. Issue #197 restores
// the exception the slot-exhaustion needs: /events DOES require the token,
// because each open stream holds a scarce resource (see the #163 note above).
// Host allow-list, no CORS, CSP frame-ancestors and the POST token guard stay
// as-is; only /vendor/* (static third-party assets, no sensitive data) remains
// cacheable.
function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
    });
    res.end(body);
}

/**
 * Constant-time token comparison. Hashing first fixes both lengths so
 * timingSafeEqual never throws, and the compare leaks nothing about the
 * secret regardless of how far the attacker's guess gets.
 */
function tokenMatches(candidate, expected) {
    const hash = (value) =>
        createHash("sha256").update(typeof value === "string" ? value : String(value ?? "")).digest();
    return timingSafeEqual(hash(candidate), hash(expected));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new ClientError("request body too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            if (!raw) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch {
                reject(new ClientError("request body is not valid JSON"));
            }
        });
        req.on("error", reject);
    });
}

function broadcastRouting(entry, routing, revision, routersUndos) {
    const data = { routing, revision: revision ?? "" };
    // Issue #181: the routers undo-stack depth travels with every broadcast so a
    // second tab can refresh its "Deshacer disponible: N" chip after a remote
    // mutation. Validated like the BOOT field (renderer/index.mjs): a non-finite
    // value is omitted, so older or unrelated frames never clobber the depth a
    // client already knows.
    if (Number.isFinite(routersUndos)) data.routersUndos = Math.max(0, Math.trunc(routersUndos));
    const payload = `event: routing\ndata: ${JSON.stringify(data)}\n\n`;
    // Issue #127: a write to a socket that died mid-broadcast must not abort the
    // whole loop (that dropped updates for the healthy windows and, after the #120
    // guard, degraded the user's successful save). Drop the broken client and keep
    // pushing to the rest; the response 'error' listener added on connect handles
    // the asynchronous broken-pipe case.
    for (const client of entry.clients) {
        try {
            client.write(payload);
        } catch {
            entry.clients.delete(client);
            try {
                client.destroy?.();
            } catch {
                /* socket already gone */
            }
        }
    }
}

/**
 * Issue #144: the machine-local error log (extension channel + stderr
 * fallback) must not carry full stack traces by default — traces embed the
 * user's absolute paths (checkout, COPILOT_HOME). The default line is the
 * error class name + message, with drive-letter and POSIX absolute paths
 * scrubbed (an ENOENT message embeds the failing path). Setting the explicit
 * debug flag MODEL_ROUTER_DEBUG_STACK=1 restores the full stack for local
 * diagnostics; nothing here ever reaches the HTTP client.
 */
export function debugStacksEnabled() {
    return process.env.MODEL_ROUTER_DEBUG_STACK === "1";
}

// Anchored like the DRIVE_PATH_LEAK guard in test/suite-helpers.mjs: a
// standalone drive letter + separator starts an absolute Windows path, so the
// "p:/" of "https://…" or prose like "time:/" never matches.
const DRIVE_PATH_RE = /(?<![A-Za-z0-9_.-])[A-Za-z]:[\\/][^\s'"`,;)]*/g;
// POSIX absolute path with at least one nested segment ("/tmp/x/y.json"); the
// lookbehind excludes "://" URLs (including the second slash of "//").
const POSIX_PATH_RE = /(?<![\w:/])\/(?:[^\s'"`,;)]+\/)+[^\s'"`,;)]*/g;

/** Replace absolute filesystem paths in free-form text with "<path>". */
export function scrubPaths(text) {
    return String(text ?? "").replace(DRIVE_PATH_RE, "<path>").replace(POSIX_PATH_RE, "<path>");
}

// Issue #197: the SSE token travels as a query param (?token=…), so a request
// URL that ends up inside an error message (fetch/URL failures embed the href
// they were given) would copy the per-instance secret into the machine-local
// log. Any text headed for the log is redacted: the parameter name stays so
// the line is still diagnosable, its value never does.
const TOKEN_QUERY_RE = /([?&]token=)[^&\s"'`,;)\\]*/gi;

/** Replace `?token=<value>` / `&token=<value>` query params with a placeholder. */
export function redactToken(text) {
    return String(text ?? "").replace(TOKEN_QUERY_RE, "$1<redacted>");
}

/**
 * Default machine-local log line for an unexpected error: "<name>: <message>"
 * with absolute paths scrubbed. With MODEL_ROUTER_DEBUG_STACK=1 the original
 * (unscrubbed) stack is appended, because the flag is an explicit opt-in to
 * full local diagnostics.
 */
export function formatErrorForLog(error) {
    const name = redactToken(scrubPaths(error?.name ?? "Error"));
    let message = error?.message;
    if (typeof message !== "string") {
        // Non-error values (strings thrown by older code, etc.): log them as
        // the message instead of swallowing them.
        message =
            typeof error === "string" || typeof error === "number" || typeof error === "boolean"
                ? String(error)
                : "";
    }
    message = redactToken(scrubPaths(message));
    const head = message ? `${name}: ${message}` : name;
    if (!debugStacksEnabled()) return head;
    const stack = typeof error?.stack === "string" ? redactToken(error.stack) : "";
    return stack ? `${head}\n${stack}` : head;
}

/**
 * Boot a loopback server on an ephemeral port.
 *
 * deps: { fetchCatalog, fetchBenchmarks, applySubagentSettings, logError, broadcast,
 *         sseMaxConnections, sseHeartbeatMs, sseRetryMs, reconcileRouters,
 *         requestTimeoutMs, headersTimeoutMs, keepAliveTimeoutMs } —
 * the first three already bound to the live session by extension.mjs;
 * logError (issue #108) receives the detail of unexpected request failures
 *   that are deliberately hidden from the HTTP client; the sse* overrides
 *   (issue #163) tune the /events hardening and default to the production
 *   policy documented in the README; reconcileRouters (issue #178) is the
 *   rename-recovery hook run before the server can serve a single routers
 *   read, overridable so tests can simulate a failing recovery; the *TimeoutMs
 *   overrides (issue #278) tune the anti slow-client limits for tests.
 */
export async function startServer(deps) {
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
    // a stream leaves no timer behind.
    const entry = { server: null, url: "", clients: new Set(), token: "", heartbeats: new Map() };
    // Per-instance secret handed to the canvas only through the rendered HTML.
    // Mutations must echo it back, so other local processes or rebound DNS
    // names cannot rewrite the routing policy. No Access-Control-Allow-Origin
    // header is ever sent: cross-origin pages cannot read or touch this server.
    const token = randomBytes(16).toString("hex");
    entry.token = token;
    let boundPort = 0;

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

    /**
     * Issue #120: routing mutations persist first (saveRouting / resetRouting /
     * undoRouting) and only then push subagent settings and broadcast over SSE.
     * Once the write landed on disk the state IS the new one, so a failure in a
     * post-persist step must not answer 500: that left the canvas on a stale
     * revision and its next save/retry hit a spurious 412. These steps now
     * degrade to a 200 that carries the new revision plus a curated warning, and
     * the failure is recorded here so it stays visible in the diagnostics panel
     * and the extension log instead of being silently swallowed. Bounded to the
     * latest DEGRADED_MAX events; each entry is sanitized (step + error name,
     * never a raw message, path or stack).
     */
    const DEGRADED_MAX = 25;
    const degraded = [];

    function recordDegraded({ endpoint, step, error }) {
        // The full detail (message, name, stack) reaches only the local extension
        // channel; the client-facing record stays generic so it cannot leak even an
        // error class name, matching the #108 sanitization contract.
        reportUnexpected(error);
        degraded.push({
            at: new Date().toISOString(),
            endpoint: String(endpoint ?? ""),
            step,
        });
        if (degraded.length > DEGRADED_MAX) degraded.shift();
    }

    /**
     * Issue #142: the server stays locale-agnostic. It ships a stable, machine
     * readable code (the failing step) next to the curated Spanish fallback so
     * the canvas can translate the note through its own bilingual L(es, en)
     * helper (client-core.mjs) keyed on UI_LANG. The ES text remains for older
     * clients and any code the client does not recognize.
     */
    function degradedWarning(step) {
        return step === "applySubagentSettings"
            ? "Guardado, pero no se pudo aplicar a la sesión activa. Reintenta la aplicación o revisa el registro de la extensión."
            : "Guardado, pero no se pudo notificar a las ventanas abiertas. Reabre el canvas para ver el estado actualizado.";
    }

    /**
     * Runs the post-persist notification steps, isolating each so a throw becomes
     * a recorded degradation instead of an HTTP 500. Returns the resolved
     * `applied` flag, a user-facing warning ("" when nothing degraded) and the
     * stable code identifying which step degraded ("" when nothing did).
     */
    async function notifyAfterPersist({ endpoint, routing, revision }) {
        let applied = false;
        let warning = "";
        let warningCode = "";
        try {
            applied = await applySubagentSettings(routing);
        } catch (error) {
            recordDegraded({ endpoint, step: "applySubagentSettings", error });
            applied = false;
            warning = degradedWarning("applySubagentSettings");
            warningCode = "applySubagentSettings";
        }
        try {
            // Issue #181: routing mutations also echo the routers undo-stack depth
            // so every tab keeps its "Deshacer disponible: N" chip in sync.
            (broadcast ?? broadcastRouting)(entry, routing, revision, await routersUndoDepth());
        } catch (error) {
            recordDegraded({ endpoint, step: "broadcastRouting", error });
            if (!warning) {
                warning = degradedWarning("broadcastRouting");
                warningCode = "broadcastRouting";
            }
        }
        return { applied, warning, warningCode };
    }

    /** Merges the runtime degraded events into a catalog diagnostics object. */
    function withDegraded(diag) {
        const out = diag ?? {};
        out.degraded = degraded.slice();
        return out;
    }

    /**
     * Issue #181: routers mutations (save/rename/delete/undo) change the undo-stack
     * depth but never touch routing.json, so historically they emitted no SSE frame
     * — a second tab kept showing a stale "Deshacer disponible: N". They now push a
     * routing frame carrying the fresh depth. routing.json itself is unchanged, so
     * the current document is echoed back to keep every tab consistent. A failed
     * notification degrades (recorded) rather than turning a committed mutation into
     * an error reply, matching the #120 post-persist contract.
     */
    async function broadcastRoutersDepth(undos) {
        try {
            const routing = await loadRouting();
            const revision = await routingRevision();
            (broadcast ?? broadcastRouting)(entry, routing, revision, undos);
        } catch (error) {
            recordDegraded({ endpoint: "routers", step: "broadcastRouting", error });
        }
    }

    async function handle(req, res) {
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
            req.setTimeout(requestTimeoutMs, () => {
                req[REQUEST_TIMED_OUT] = true;
                if (!res.headersSent) {
                    sendJson(res, 408, { error: REQUEST_TIMEOUT_ERROR });
                }
                req.destroy();
            });
            res.on("finish", () => req.setTimeout(0));
        }

        // DNS-rebinding guard: only answer for the loopback host we bound to.
        const host = req.headers.host ?? "";
        if (boundPort && host !== `127.0.0.1:${boundPort}`) {
            sendJson(res, 403, { error: "unexpected Host" });
            return;
        }

        if (req.method === "POST" && !tokenMatches(req.headers["x-router-token"], token)) {
            sendJson(res, 403, { error: "missing or invalid X-Router-Token" });
            return;
        }

        if (isSse) {
            // Issue #278: SSE streams are long-lived by design; they were left
            // out of the request idle timer above, but disarm any socket timeout
            // defensively so this branch never inherits one.
            req.setTimeout(0);
            // Issue #197: SSE admission is gated on the same per-instance token
            // the POST mutations use. EventSource cannot send custom headers, so
            // the canvas passes it as ?token=… (client-actions.mjs); the compare
            // reuses tokenMatches, i.e. the same constant-time hashing as the
            // header check. This runs BEFORE the slot bookkeeping below, so an
            // unauthenticated connection can never occupy one of the
            // sseMaxConnections streams: without the gate any loopback process
            // could park 4 idle sockets and leave the canvas on a permanent 503
            // (worse still with the ~60s client backoff of #177). A non-200 is
            // fatal to EventSource, which is fine here: a legitimate canvas
            // always knows the token, and the client backoff covers restarts.
            if (!tokenMatches(url.searchParams.get("token"), token)) {
                sendJson(res, 403, { error: "missing or invalid token" });
                return;
            }
            // Issue #163 (1): admission control. entry.clients is the live-slot
            // registry (broadcastRouting prunes dead entries on write failure),
            // so its size is the authoritative concurrent-connection count.
            if (entry.clients.size >= sseMaxConnections) {
                // Issue #163 (1) + #177: admission control. A non-200 status is
                // fatal to EventSource (the source goes CLOSED, the body is not
                // parsed, no auto-reconnect), so this MUST NOT be an event
                // stream and MUST NOT carry a `retry:` hint: the client owns
                // the backoff (client-actions.mjs, exponential, ~60s cap). The
                // reply is a plain 503 with no-store and no CORS headers, and
                // leaves the already-connected clients untouched.
                res.writeHead(503, {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Cache-Control": "no-store",
                    Connection: "close",
                });
                res.end(`SSE connection limit reached (${sseMaxConnections}); retry later\n`);
                return;
            }
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-store",
                Connection: "keep-alive",
                // Issue #163 (4): normal drops (server restart, proxy blip)
                // reconnect after a few seconds, not instantly.
                "X-Accel-Buffering": "no",
            });
            res.write(`retry: ${sseRetryMs}\n\n: connected\n\n`);
            entry.clients.add(res);
            // Issue #163 (3): one cleanup point for every exit path (client
            // close, reset, write failure). It frees the slot AND clears the
            // heartbeat, so a dead socket can never keep a timer running.
            const dropClient = () => {
                entry.clients.delete(res);
                const timer = entry.heartbeats.get(res);
                if (timer) {
                    clearInterval(timer);
                    entry.heartbeats.delete(res);
                }
            };
            // Issue #163 (2): periodic comment frame keeps intermediaries warm
            // and detects dead clients: a write that throws means the socket
            // is gone, so the slot is released immediately instead of waiting
            // for the next broadcast to notice.
            const heartbeat = setInterval(() => {
                if (!entry.clients.has(res) || res.writableEnded) {
                    dropClient();
                    return;
                }
                try {
                    res.write(": ping\n\n");
                } catch {
                    dropClient();
                }
            }, sseHeartbeatMs);
            // Do not keep the process alive for the keep-alive alone.
            heartbeat.unref?.();
            entry.heartbeats.set(res, heartbeat);
            req.on("close", dropClient);
            // Issue #127: without an 'error' listener, a write to a socket that
            // closed asynchronously emits an unhandled 'error' event that can crash
            // the whole extension process. Unregister the dead client instead.
            res.on("error", dropClient);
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
            const catalog = await fetchCatalog({
                refresh: url.searchParams.get("refresh") === "1",
                providerLabels: routing.providerLabels,
            });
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

        if (req.method === "POST" && url.pathname.startsWith("/routers/")) {
            try {
                const body = await readBody(req);
                let result;
                if (url.pathname === "/routers/save") {
                    result = await saveRouter(body, { baseRevision: body.baseRevision, originalName: body.originalName });
                } else if (url.pathname === "/routers/delete") {
                    result = await deleteRouter(body?.name, { baseRevision: body.baseRevision });
                } else if (url.pathname === "/routers/undo") {
                    result = await undoRouters();
                } else if (url.pathname === "/routers/apply") {
                    const all = await loadRouters();
                    const wanted = typeof body?.name === "string" ? body.name.trim() : "";
                    const router = wanted ? all.find((r) => r.name === wanted) : all[0];
                    if (!router) {
                        sendJson(res, 400, { error: wanted ? `No existe el router «${wanted}».` : "No hay routers que aplicar." });
                        return;
                    }
                    const catalog = await fetchCatalog({ refresh: true });
                    const { patch, unresolved, matched } = applyRouterPatch(router, catalog?.providers ?? catalog);
                    const routing = await saveRouting(patch);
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
                    sendJson(res, 404, { error: "not found" });
                    return;
                }
                // Issue #181: save/rename/delete/undo already carry the new depth in
                // `result.undos`; push it over SSE so other tabs sync their undo chip.
                // /routers/apply changed routing.json and already broadcast it through
                // notifyAfterPersist, so it is skipped here to avoid a duplicate frame.
                if (url.pathname !== "/routers/apply") {
                    await broadcastRoutersDepth(result?.undos);
                }
                sendJson(res, 200, result);
            } catch (error) {
                if (error && typeof error === "object" && error.status === 412) {
                    sendJson(res, 412, {
                        error: String(error?.message ?? error),
                        conflict: true,
                        routers: error.routers ?? [],
                        revision: error.revision ?? "",
                    });
                    return;
                }
                // Issue #108: only curated ClientError messages reach the client.
                if (error instanceof ClientError) {
                    sendJson(res, 400, { error: error.message });
                    return;
                }
                reportUnexpected(error);
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR });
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
                // Issue #182: this check is only fully reliable against writers in
                // THIS process; each canvas instance runs its own loopback server
                // over the same artifacts directory, so concurrent cross-process
                // writes inside the read-then-write window are best-effort, not
                // guaranteed (documented limitation, see routing-persistence.mjs).
                const baseRevision = typeof body?.baseRevision === "string" ? body.baseRevision : "";
                if (baseRevision) {
                    const current = await routingRevision();
                    if (current !== baseRevision) {
                        sendJson(res, 412, {
                            error: "Otra escritura guardó cambios antes que tú (entre procesos distintos la detección es solo de mejor esfuerzo).",
                            conflict: true,
                            routing: await loadRouting(),
                            revision: current,
                        });
                        return;
                    }
                }
                let routing;
                if (url.pathname === "/undo") {
                    routing = await undoRouting();
                } else if (url.pathname === "/reset") {
                    routing = await resetRouting();
                } else {
                    const { baseRevision: _base, ...patch } = body;
                    routing = await saveRouting(patch);
                }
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
            } catch (error) {
                // Issue #108: only curated ClientError messages reach the client.
                if (error instanceof ClientError) {
                    sendJson(res, 400, { error: error.message });
                    return;
                }
                reportUnexpected(error);
                sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR });
            }
            return;
        }

        if (req.method === "GET" && url.pathname.startsWith("/vendor/")) {
            const name = url.pathname.slice("/vendor/".length);
            // Basename only, .js only: never let a request walk out of vendor/.
            if (!/^[A-Za-z0-9._-]+\.js$/.test(name) || name.includes("..")) {
                sendJson(res, 404, { error: "not found" });
                return;
            }
            try {
                const source = await readFile(join(VENDOR_DIR, name));
                // Deliberate exception to the no-store rule (issue #107):
                // immutable third-party bundle, contains no routing data.
                res.writeHead(200, {
                    "Content-Type": "text/javascript; charset=utf-8",
                    "Cache-Control": "public, max-age=86400",
                });
                res.end(source);
            } catch {
                sendJson(res, 404, { error: `${name} is not bundled` });
            }
            return;
        }

        if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
            const routing = await loadRouting();
            const catalog = await fetchCatalog({ providerLabels: routing.providerLabels });
            const benchmarks = await fetchBenchmarks();
            res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                // The page embeds the per-instance router token: caching it
                // would outlive the server that minted it (issue #107).
                "Cache-Control": "no-store",
                // frame-ancestors 'none': an external page that guesses the
                // ephemeral loopback port must not iframe the canvas and drive
                // it with the BOOT.routerToken it can read there. The inline
                // allowances cover exactly what renderHtml emits (inline module
                // scripts + <style>); everything else stays same-origin.
                "Content-Security-Policy":
                    "default-src 'self'; script-src 'self' 'unsafe-inline'; " +
                    "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
                    "font-src 'self' data:; connect-src 'self'; worker-src blob: 'self'; " +
                    "object-src 'none'; frame-ancestors 'none'",
            });
            res.end(
                renderHtml({
                    routing,
                    catalog,
                    catalogDiagnostics: withDegraded(catalogDiagnostics(routing, catalog)),
                    benchmarks,
                    effortLevels: EFFORT_LEVELS,
                    subagentTypes: BUILTIN_SUBAGENT_TYPES,
                    modelPolicies: MODEL_POLICIES,
                    routerToken: token,
                    routingRevision: await routingRevision(),
                    routers: await loadRouters(),
                    routersRevision: await routersRevision(),
                    routersUndos: await routersUndoDepth(),
                })
            );
            return;
        }

        sendJson(res, 404, { error: "not found" });
    }

    // Issue #108: a rejection that escapes `handle` used to crash the server
    // through an unhandled rejection (and could leak internals). It now always
    // replies with the sanitized generic 500.
    const server = createServer((req, res) => {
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
            sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR });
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

    await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    boundPort = port;
    entry.server = server;
    entry.url = `http://127.0.0.1:${port}/`;
    return entry;
}

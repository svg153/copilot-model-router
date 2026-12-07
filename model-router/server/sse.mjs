// Server-Sent Events for the loopback server: the broadcast that pushes a
// routing frame to every live client, the /events connect handler (token gate,
// slot admission, heartbeat), and the SSE tuning defaults. Depends only on the
// http primitives, never on routes/persistence, so there is no import cycle.

import { sendJson, tokenMatches } from "./http.mjs";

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
// token as the POST mutations. Issue #467 moved that token out of the URL:
// it rides in the `Authorization: Bearer …` header instead of a ?token= query
// param (the canvas reads the stream with fetch() now, which CAN send custom
// headers), so the secret no longer leaks into access logs, proxies or
// browser history. Unauthenticated requests are refused BEFORE a slot is
// taken, so an attacker can no longer exhaust the pool.
export const SSE_MAX_CONNECTIONS = 4;
// Comment frames ("heartbeat") keep intermediaries alive; SSE clients ignore
// lines starting with ':'.
export const SSE_HEARTBEAT_MS = 20_000;
// Reconnect hint emitted as an SSE `retry:` frame on a *successfully opened*
// stream. Issue #467: the fetch-based canvas client owns its backoff and
// ignores the hint; a normal drop (restart, proxy blip) reconnects after a few
// seconds via client-sse.mjs instead of instantly.
// Issue #177: an over-limit /events reply is now a clean 503, NOT an event
// stream. Per the EventSource spec any non-200 status is fatal — the source
// goes CLOSED, the body is never parsed and there is no automatic reconnect —
// so the old "429 + retry: 30000" frame was misleading: a rejected tab (bare
// `new EventSource("/events")`, no onerror) stayed dead forever. Backoff now
// lives entirely in the client (client-sse.mjs): exponential with a ~60s
// cap, reset on a successful open. The server just signals "try again later".
export const SSE_RETRY_MS = 3_000;

export function broadcastRouting(entry, routing, revision, routersUndos) {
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

// Issue #467: the per-instance token arrives as `Authorization: Bearer <token>`
// (the fetch-based canvas client can send custom headers, EventSource could
// not — that is why #197 had to use ?token=). Anything that is not a Bearer
// scheme yields null, and tokenMatches(null, …) never matches, so a missing
// or malformed header is refused exactly like a wrong one.
export function bearerToken(headers) {
    const value = headers?.authorization;
    if (typeof value !== "string") return null;
    const match = /^Bearer[ \t]+(\S+)$/i.exec(value.trim());
    return match ? match[1] : null;
}

/**
 * Handles a GET /events request (the caller has already confirmed method,
 * path and the Host guard, and left the per-request idle timer for this
 * long-lived stream). Owns the #197/#467 token gate (Authorization header),
 * the #163 slot admission and heartbeat, and the reconnect hint. Answers
 * 403/503 or opens the stream; the request is fully handled either way, so
 * the caller returns immediately.
 */
export function connect(entry, req, res, { sseMaxConnections, sseHeartbeatMs, sseRetryMs }) {
    // Issue #278: SSE streams are long-lived by design; they were left
    // out of the request idle timer above, but disarm any socket timeout
    // defensively so this branch never inherits one.
    req.setTimeout(0);
    // Issue #197 + #467: SSE admission is gated on the same per-instance
    // token the POST mutations use, carried as `Authorization: Bearer …`
    // (client-sse.mjs opens the stream with fetch(), so it can send the
    // header). The compare reuses tokenMatches, i.e. the same constant-time
    // hashing as the X-Router-Token check. A legacy ?token= query param is
    // deliberately NOT read: the secret must stay out of URLs. This runs
    // BEFORE the slot bookkeeping below, so an unauthenticated connection
    // can never occupy one of the sseMaxConnections streams: without the
    // gate any loopback process could park 4 idle sockets and leave the
    // canvas on a permanent 503 (worse still with the ~60s client backoff
    // of #177). The fetch-based client treats a non-200 as fatal and owns
    // the retry backoff, which is fine here: a legitimate canvas always
    // knows the token, and the backoff covers restarts.
    if (!tokenMatches(bearerToken(req.headers), entry.token)) {
        sendJson(res, 403, { error: "missing or invalid token" });
        return;
    }
    // Issue #163 (1): admission control. entry.clients is the live-slot
    // registry (broadcastRouting prunes dead entries on write failure),
    // so its size is the authoritative concurrent-connection count.
    if (entry.clients.size >= sseMaxConnections) {
        // Issue #163 (1) + #177: admission control. A non-200 status means the
        // stream never opened (fatal to the fetch-based client too: no body to
        // parse, no auto-reconnect), so this MUST NOT be an event
        // stream and MUST NOT carry a `retry:` hint: the client owns
        // the backoff (client-sse.mjs, exponential, ~60s cap). The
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
    // Issue #163 (3): one cleanup point for every exit path (client
    // close, reset, write failure). It frees the slot AND clears the
    // heartbeat, so a dead socket can never keep a timer running.
    // Issue #360: idempotent by construction (delete + clearInterval
    // of a live timer only), so firing on several exit events at once
    // — e.g. a request 'error' immediately followed by 'close' — is safe.
    const dropClient = () => {
        entry.clients.delete(res);
        const timer = entry.heartbeats.get(res);
        if (timer) {
            clearInterval(timer);
            entry.heartbeats.delete(res);
        }
    };
    // Issue #360: the listeners are bound BEFORE the heartbeat exists and
    // the whole registration block is guarded, so no path can leave the
    // interval running: if any step after writeHead throws (a broken pipe
    // on the first frames, or a failed timer registration), dropClient
    // releases the slot and clears the timer before the error propagates
    // to the caller's generic 500 handler.
    req.on("close", dropClient);
    // Issue #360: a request-side network error must drop the client too.
    // Node normally emits 'close' afterwards, but relying on that ordering
    // is exactly the leak this issue is about; dropClient is idempotent.
    req.on("error", dropClient);
    // Issue #127: without an 'error' listener, a write to a socket that
    // closed asynchronously emits an unhandled 'error' event that can crash
    // the whole extension process. Unregister the dead client instead.
    res.on("error", dropClient);
    try {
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
    } catch (error) {
        dropClient();
        throw error;
    }
}

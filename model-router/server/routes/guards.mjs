// Issue #842: cross-cutting transport guards extracted verbatim from
// routes.mjs. Applies, in the original order: the #278 idle timer (SSE
// exempt), the DNS-rebinding Host guard (#745), the #801 per-route GET gate
// and the #751 POST token/IP rate gate, then the POST token check. Returns
// true when a response was already sent (the caller must stop), false when
// the request may continue to the domain routes.

import {
    RATE_LIMITED_ERROR,
    REQUEST_TIMEOUT_ERROR,
    REQUEST_TIMED_OUT,
    rateLimitKey,
    sendJson,
    setRateLimitHeaders,
    tokenMatches,
} from "../http.mjs";

export function createGuards({ entry, requestTimeoutMs, scheduleTimeout, postRateLimiter, routeRateGate, diagnostics }) {
    // Issue #918: the diagnostics tally is optional so existing callers keep
    // working untouched; every denial is recorded here, right where the 429 is
    // answered, so GET /diagnostics can never drift from the gates.
    const recordRateLimited = diagnostics
        ? (pathname, gate) => diagnostics.recordRateLimited(pathname, gate)
        : () => {};
    return function guards(req, res, url, isSse) {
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
        // alive. SSE /events is long-lived by design: it is exempt (the caller
        // passes isSse), leaving the #163 heartbeat and slot limits to govern it.
        // Once the response finishes the timer is cleared so it can never sever a
        // healthy keep-alive connection.
        if (!isSse && requestTimeoutMs > 0) {
            scheduleTimeout(req, requestTimeoutMs, () => {
                req[REQUEST_TIMED_OUT] = true;
                if (!res.headersSent) {
                    sendJson(res, 408, { error: REQUEST_TIMEOUT_ERROR, code: "request-timeout" });
                }
                req.destroy();
            });
            res.on("finish", () => scheduleTimeout(req, 0));
        }

        // DNS-rebinding guard: only answer for the loopback host we bound to.
        // Issue #745: every error reply ships a stable machine-readable code so
        // the canvas can localize it (errorCodeDetail) instead of echoing raw text.
        const host = req.headers.host ?? "";
        if (entry.boundPort && host !== `127.0.0.1:${entry.boundPort}`) {
            sendJson(res, 403, { error: "unexpected Host", code: "unexpected-host" });
            return true;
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
                recordRateLimited(url.pathname, "route");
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
                return true;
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
                // Issue #918: count the denial by the request pathname (not the
                // hashed bucket key — the tally stays aggregate-only).
                recordRateLimited(url.pathname, "post");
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
                return true;
            }
            setRateLimitHeaders(res, {
                limitPerMinute: postRateLimiter.limitPerMinute,
                remaining: decision.remaining,
            });
        }

        if (req.method === "POST" && !tokenMatches(req.headers["x-router-token"], entry.token)) {
            sendJson(res, 403, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
            return true;
        }

        return false;
    };
}

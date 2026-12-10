// Low-level HTTP + error-sanitization primitives shared by the loopback server
// modules (routes, sse, persistence, entry point). Pure building blocks: no
// server state and no dependency on the other server/* modules, so importing
// this file never forms a cycle.

import { createHash, timingSafeEqual } from "node:crypto";
import { ClientError } from "../routing.mjs";
import { readEnv, readFlag } from "../routing/env.mjs";

export const MAX_BODY_BYTES = 256 * 1024;

// Issue #751: in-memory sliding-window rate limit for token-guarded POSTs.
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_PER_MIN = 300;
// Issue #761: hard cap on tracked bucket keys (memory hardening). The hit Map
// is LRU-bounded at this many keys: a purge runs whenever the cap is exceeded,
// first dropping buckets whose window has fully expired, then (only if still
// over the cap) the least-recently-hit buckets. A non-positive maxKeys means
// "no cap" (kill-switch convention, same as limitPerMinute).
export const DEFAULT_MAX_RATE_LIMIT_KEYS = 10_000;

/**
 * Issue #751: resolve the effective per-minute budget. A numeric deps override
 * (tests, future tuning) wins when positive; otherwise the env var
 * ROUTER_RATE_LIMIT_PER_MIN is parsed, falling back to the default for
 * missing/invalid/non-positive values (the schema default is "300", so the
 * practical floor is one request per minute at the low end).
 */
export function resolveRateLimitPerMin(override) {
    if (typeof override === "number" && Number.isFinite(override) && override > 0) {
        return Math.floor(override);
    }
    const parsed = Number.parseInt(readEnv("ROUTER_RATE_LIMIT_PER_MIN"), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RATE_LIMIT_PER_MIN;
}

/**
 * Issue #751: bucket key for a request. A supplied token hashes to a stable,
 * non-reversible label (the secret never sits in the map); without one the
 * client socket address buckets the request. Never logged anywhere.
 */
export function rateLimitKey(headers, remoteAddress) {
    const token = headers?.["x-router-token"];
    if (typeof token === "string" && token) {
        return `token:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
    }
    return `ip:${remoteAddress ?? "unknown"}`;
}

/**
 * Issue #751: sliding-window limiter factory (kept as a pure factory so tests
 * can inject the clock). Tracks a timestamp per hit per bucket key; a request
 * is allowed while fewer than `limitPerMinute` hits sit inside the trailing
 * `windowMs`. A non-positive limit disables the gate entirely (kill-switch
 * semantics, same convention as requestTimeoutMs). `check` returns
 * { allowed, retryAfterSeconds } — retryAfterSeconds is how long until the
 * oldest hit in the window expires (minimum 1 so the header is never "0").
 *
 * Issue #761: bounded memory. The Map is capped at `maxKeys` (default
 * DEFAULT_MAX_RATE_LIMIT_KEYS = 10,000) so a long-lived server with rotating
 * tokens or many source addresses cannot grow it without limit. Every hit
 * re-inserts its key (Map iteration order doubles as LRU order); once the cap
 * is exceeded a purge drops fully-expired buckets first and, only if still
 * over the cap, the least-recently-hit buckets. The observable semantics for
 * keys inside the window and the LRU-refreshed keys are unchanged: same
 * threshold, same window, same 429 + Retry-After contract.
 */
export function createRateLimiter({
    limitPerMinute = DEFAULT_RATE_LIMIT_PER_MIN,
    windowMs = RATE_LIMIT_WINDOW_MS,
    maxKeys = DEFAULT_MAX_RATE_LIMIT_KEYS,
    now = () => Date.now(),
} = {}) {
    const hits = new Map();

    // Issue #761: memory purge, invoked only when the LRU cap is exceeded.
    // Pass 1 removes buckets whose newest hit is older than the window (they
    // could never deny again). Pass 2 removes the least-recently-hit buckets
    // (Map insertion order, refreshed on every hit) until the cap holds.
    function evict(t) {
        if (!(maxKeys > 0)) return;
        for (const [key, list] of hits) {
            if (list[list.length - 1] + windowMs <= t) hits.delete(key);
        }
        while (hits.size > maxKeys) {
            const oldest = hits.keys().next();
            if (oldest.done) break;
            hits.delete(oldest.value);
        }
    }

    return {
        // Issue #801: the decision now also carries `remaining` (hits left in
        // the window after this one) so the per-route gate can ship the
        // RateLimit-Remaining header; additive, the #751/#766 consumers only
        // read `allowed` and `retryAfterSeconds`.
        check(key) {
            if (!(limitPerMinute > 0)) return { allowed: true, retryAfterSeconds: 0, remaining: 0 };
            const t = now();
            const cutoff = t - windowMs;
            let list = hits.get(key) ?? [];
            list = list.filter((ts) => ts > cutoff);
            if (list.length >= limitPerMinute) {
                hits.set(key, list);
                const retryAfterSeconds = Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000));
                return { allowed: false, retryAfterSeconds, remaining: 0 };
            }
            list.push(t);
            // Re-insert so Map order reflects recency (LRU); then enforce cap.
            hits.delete(key);
            hits.set(key, list);
            if (hits.size > maxKeys) evict(t);
            return { allowed: true, retryAfterSeconds: 0, remaining: Math.max(0, limitPerMinute - list.length) };
        },
        // Issue #815: the effective budget, so the POST gate can ship the
        // RateLimit-Limit header without re-resolving it (an injected limiter
        // reports its own limit, kill-switch included).
        get limitPerMinute() {
            return limitPerMinute;
        },
        // Issue #761: tracked bucket count (bounded by maxKeys); used by tests.
        get size() {
            return hits.size;
        },
    };
}

/**
 * Issue #815: unified RateLimit-* headers for the two gates. A response that
 * PASSES a gate carries `RateLimit-Limit` + `RateLimit-Remaining` (attached via
 * `setHeader`, which Node merges into the later `writeHead` of `sendJson`); a
 * response the gate DENIES ships the full set plus `Retry-After` through
 * `sendJson` directly. An ungated request (limit 0, kill-switch) gets no
 * headers, and the bucket key never reaches a header or a log. Test doubles
 * without `setHeader` are simply skipped.
 */
export function setRateLimitHeaders(res, { limitPerMinute, remaining }) {
    if (!(limitPerMinute > 0) || typeof res.setHeader !== "function") return;
    res.setHeader("RateLimit-Limit", String(limitPerMinute));
    res.setHeader("RateLimit-Remaining", String(remaining));
}

// Issue #801: fixed neutral wire text for every 429 (both the #751 POST gate
// and the per-route gate below), shared so the two gates can never drift.
export const RATE_LIMITED_ERROR = "Too many requests; slow down and retry.";

/**
 * Issue #801: per-route sliding-window budgets for the token-free HTTP
 * surface. The #751 limiter gates token-guarded POSTs under one global
 * budget; this map adds an independent per-pathname budget for the GET
 * endpoints that need no token (and the apply-preview dry run), so a flood
 * on one route can never exhaust the budget of another. Paths absent from
 * the map stay ungated: the SSE /events stream (own slot cap, #163/#197),
 * the cacheable static /vendor/* bundles (#107 exception) and unknown 404s
 * keep their existing behavior. Values are requests per window minute; a
 * non-positive value (or a missing key) means "ungated" — the same
 * kill-switch convention as limitPerMinute.
 */
export const DEFAULT_ROUTE_RATE_LIMITS = Object.freeze({
    "/": 120,
    "/index.html": 120,
    "/routing": 120,
    "/defaults": 120,
    "/catalog": 60,
    "/data": 60,
    "/routers": 120,
    "/routers/metrics": 120,
    "/routers/export": 30,
    "/routers/export-router": 30,
    "/routers/export-bulk": 30,
    "/routers/apply-preview": 30,
    "/routers/playground": 30,
    "/routers/drift": 30,
    "/failover/export": 30,
    // Issue #916: routing.json import — same budget as the export surface.
    "/routing/import": 30,
    // Issue #918: token-guarded observability snapshot — same budget as the
    // export surface so polling it can never exhaust another route's bucket.
    "/diagnostics": 30,
    // Issue #943: token-guarded cost/latency comparator — same budget as the
    // export surface (catalog merge + probe snapshot read, never a network call).
    "/compare/models": 30,
});

/**
 * Issue #814: resolve the effective per-route budget table. A deps override
 * (tests, future tuning) wins when it is a plain object; otherwise the env var
 * ROUTE_RATE_LIMITS_JSON is parsed strictly: it must be valid JSON describing
 * an object whose keys are pathnames ("/...") and whose values are non-negative
 * integers (a 0 value is the per-route kill-switch — that pathname stays
 * ungated, same convention as resolveRouteRateLimit). Anything else — missing,
 * unparsable, non-object, bad key, negative or fractional value — falls back to
 * the frozen DEFAULT_ROUTE_RATE_LIMITS with a one-line console warning, so a
 * typo in the env var can never disable or distort the whole gate.
 */
export function resolveRouteRateLimits(override) {
    if (override && typeof override === "object" && !Array.isArray(override)) {
        return override;
    }
    const raw = readEnv("ROUTE_RATE_LIMITS_JSON");
    if (raw == null || raw === "") return DEFAULT_ROUTE_RATE_LIMITS;
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch {
        parsed = null;
    }
    const valid =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
        Object.entries(parsed).every(
            ([path, limit]) => path.startsWith("/") && Number.isInteger(limit) && limit >= 0
        );
    if (!valid) {
        console.warn(
            "[model-router] warning: ROUTE_RATE_LIMITS_JSON is not a valid object of path -> non-negative integer budgets; using DEFAULT_ROUTE_RATE_LIMITS."
        );
        return DEFAULT_ROUTE_RATE_LIMITS;
    }
    return Object.freeze({ ...parsed });
}

/**
 * Issue #801: resolve the per-minute budget for a pathname. Own-property
 * lookup only (an inherited key like "constructor" is never a budget),
 * returning 0 — "ungated" — for anything missing or non-positive.
 */
export function resolveRouteRateLimit(pathname, limits = DEFAULT_ROUTE_RATE_LIMITS) {
    const limit = limits && Object.prototype.hasOwnProperty.call(limits, pathname) ? limits[pathname] : 0;
    return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
}

/**
 * Issue #801: per-route limiter factory. Builds one inner sliding-window
 * limiter (createRateLimiter, the tested #751/#761 factory) per gated
 * pathname, lazily, so every route keeps an independent bucket map and its
 * own budget — the isolation guarantee the issue asks for. Bucket keys are
 * the same rateLimitKey labels as the POST gate (token hash when supplied,
 * client address otherwise; GETs are token-free, so they bucket by address).
 * `check(pathname, headers, remoteAddress)` returns the inner decision plus
 * `limitPerMinute` (0 when the path is ungated) for the RateLimit-Limit
 * header. Tests inject `limits`/`windowMs`/`now`; production uses the
 * defaults. Same memory cap (maxKeys) per inner limiter as #761.
 */
export function createRouteRateLimiter({
    // Issue #814: production (no injection) now resolves the table from
    // ROUTE_RATE_LIMITS_JSON, falling back to DEFAULT_ROUTE_RATE_LIMITS.
    limits = resolveRouteRateLimits(),
    windowMs = RATE_LIMIT_WINDOW_MS,
    maxKeys = DEFAULT_MAX_RATE_LIMIT_KEYS,
    now = () => Date.now(),
} = {}) {
    const perRoute = new Map();
    return {
        check(pathname, headers, remoteAddress) {
            const limitPerMinute = resolveRouteRateLimit(pathname, limits);
            if (!(limitPerMinute > 0)) {
                return { allowed: true, retryAfterSeconds: 0, limitPerMinute: 0, remaining: 0 };
            }
            let limiter = perRoute.get(pathname);
            if (!limiter) {
                limiter = createRateLimiter({ limitPerMinute, windowMs, maxKeys, now });
                perRoute.set(pathname, limiter);
            }
            const decision = limiter.check(rateLimitKey(headers, remoteAddress));
            return { ...decision, limitPerMinute };
        },
        // Total tracked buckets across every route (bounded by maxKeys each);
        // used by tests, same convention as createRateLimiter's `size`.
        get size() {
            let total = 0;
            for (const limiter of perRoute.values()) total += limiter.size;
            return total;
        },
    };
}

// Issue #108: raw Node/SDK errors (absolute paths, env-dependent text, stack
// frames) must never reach the canvas JSON. Anything outside the closed set of
// ClientError messages gets this generic reply, and only the extension log
// channel receives the detail.
// Issue #688: error replies ship neutral (non-localized) text next to a stable
// machine-readable code; the canvas localizes via errorCodeDetail. Keeping the
// wire text language-neutral means no hardcoded Spanish leaks into responses.
export const GENERIC_INTERNAL_ERROR = "Internal server error; check the extension log.";

// Issue #278: sanitized 408 reply for a request that stalled past the idle
// timeout. Generic, no internal detail (no path, no timer value semantics).
// Issue #688: neutral wire text, localized by the canvas via the
// "request-timeout" code the reply already carries.
export const REQUEST_TIMEOUT_ERROR = "The request timed out.";

// Issue #703: fixed neutral wire text for every 412 revision conflict (both the
// /routers/* saves and /routing), matching the renderer's "revision-conflict"
// localization. The canvas translates via the code; this text is only the
// language-neutral fallback carried on the wire.
export const REVISION_CONFLICT_ERROR = "Another write saved changes before you; reload and retry.";

// Marks a request whose socket was destroyed by the idle timeout, so the
// handler's resulting rejection is recognised as an expected disconnect rather
// than reported as an unexpected server failure.
export const REQUEST_TIMED_OUT = Symbol("requestTimedOut");

// Issue #107: every dynamic response carries no-store so routing data (model
// pins, provider labels, benchmarks) never persists in the webview's disk
// cache, an intermediate cache or a Service Worker. Plain state-read GETs
// (/routing, /routers, /catalog, /data, /defaults) stay token-free: the
// unauthenticated HTML page already embeds BOOT.routerToken, so a GET token
// check would not raise the bar against a local process. Issue #197 restores
// the exception the slot-exhaustion needs: /events DOES require the token,
// because each open stream holds a scarce resource (see the #163 note in sse.mjs).
// Host allow-list, no CORS, CSP frame-ancestors and the POST token guard stay
// as-is; only /vendor/* (static third-party assets, no sensitive data) remains
// cacheable.
export function sendJson(res, status, payload, extraHeaders) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...extraHeaders,
    });
    res.end(body);
}

/**
 * Constant-time token comparison. Hashing first fixes both lengths so
 * timingSafeEqual never throws, and the compare leaks nothing about the
 * secret regardless of how far the attacker's guess gets.
 */
export function tokenMatches(candidate, expected) {
    const hash = (value) =>
        createHash("sha256").update(typeof value === "string" ? value : String(value ?? "")).digest();
    return timingSafeEqual(hash(candidate), hash(expected));
}

export function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new ClientError("request body too large", "body-too-large"));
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
                reject(new ClientError("request body is not valid JSON", "invalid-json-body"));
            }
        });
        req.on("error", reject);
    });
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
    return readFlag("MODEL_ROUTER_DEBUG_STACK");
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

// Issue #197 (superseded by #467 for transport, kept for redaction): the SSE
// token used to travel as a query param (?token=…), so a request URL that
// ended up inside an error message (fetch/URL failures embed the href they
// were given) would copy the per-instance secret into the machine-local log.
// #467 moved the live transport to the Authorization header, but old log lines,
// third-party probes and error text can still carry the parameter — any text
// headed for the log is redacted: the parameter name stays so the line is
// still diagnosable, its value never does.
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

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
        check(key) {
            if (!(limitPerMinute > 0)) return { allowed: true, retryAfterSeconds: 0 };
            const t = now();
            const cutoff = t - windowMs;
            let list = hits.get(key) ?? [];
            list = list.filter((ts) => ts > cutoff);
            if (list.length >= limitPerMinute) {
                hits.set(key, list);
                const retryAfterSeconds = Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000));
                return { allowed: false, retryAfterSeconds };
            }
            list.push(t);
            // Re-insert so Map order reflects recency (LRU); then enforce cap.
            hits.delete(key);
            hits.set(key, list);
            if (hits.size > maxKeys) evict(t);
            return { allowed: true, retryAfterSeconds: 0 };
        },
        // Issue #761: tracked bucket count (bounded by maxKeys); used by tests.
        get size() {
            return hits.size;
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

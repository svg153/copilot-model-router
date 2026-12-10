// Issue #918: observability counters behind GET /diagnostics. Pure module —
// no HTTP, no disk, no secrets: the counters hold aggregates only (a 429 tally
// per pathname plus per-gate totals; the rate-limit bucket keys — token hashes
// and client addresses — never enter this module), the cache numbers are read
// from the #894 normalization cache observability, and the trail number is the
// bounded failover-trail store size. The endpoint composes them into one
// no-store JSON snapshot; node:test pins both halves directly.

/**
 * In-memory 429 tally for the two transport gates (issue #801 per-route GET
 * gate and issue #751 POST gate). Counting happens in routes/guards.mjs right
 * where a denial is answered, so a counter can never drift from the gate that
 * produced it.
 *
 * @returns {{
 *   recordRateLimited: (pathname: string, gate: "route" | "post") => void,
 *   counters: () => { byPath: Record<string, number>, routeGate: number, postGate: number },
 *   reset: () => void,
 * }}
 */
export function createDiagnostics() {
    /** @type {Map<string, number>} pathname -> 429 replies answered on that path */
    const byPath = new Map();
    const totals = { route: 0, post: 0 };
    return {
        recordRateLimited(pathname, gate) {
            const path = typeof pathname === "string" && pathname.startsWith("/") ? pathname : "/";
            byPath.set(path, (byPath.get(path) ?? 0) + 1);
            if (gate === "route" || gate === "post") totals[gate] += 1;
        },
        /** Fresh copy — callers can never mutate the live counters. */
        counters() {
            return {
                byPath: Object.fromEntries(byPath),
                routeGate: totals.route,
                postGate: totals.post,
            };
        },
        reset() {
            byPath.clear();
            totals.route = 0;
            totals.post = 0;
        },
    };
}

/**
 * Build the GET /diagnostics payload. Aggregates only: no bucket keys, no
 * tokens, no request text.
 *
 * @param {object} options
 * @param {{ byPath: Record<string, number>, routeGate: number, postGate: number }} options.rateCounters
 *   Snapshot from createDiagnostics().counters().
 * @param {{ hits?: number, misses?: number, evictions?: number, entries?: number, ttlMs?: number }} options.normalizationStats
 *   From routing/resolution.mjs normalizationCacheStats().
 * @param {{ entries: number, historyMax: number }} options.failoverTrailStore
 *   Bounded failover-trail store size (failover-trail-store.mjs).
 * @param {() => string} [options.now] ISO timestamp source (tests inject a fixed clock).
 * @returns {{ generatedAt: string, rateLimits: object, normalizationCache: object, failoverTrailStore: object }}
 */
export function buildDiagnosticsSnapshot({
    rateCounters,
    normalizationStats,
    failoverTrailStore,
    now = () => new Date().toISOString(),
}) {
    const hits = Number(normalizationStats?.hits) || 0;
    const misses = Number(normalizationStats?.misses) || 0;
    const lookups = hits + misses;
    return {
        generatedAt: now(),
        rateLimits: {
            // 429 replies answered per gated pathname, plus one total per gate.
            byPath: { ...(rateCounters?.byPath ?? {}) },
            routeGate: rateCounters?.routeGate ?? 0,
            postGate: rateCounters?.postGate ?? 0,
        },
        normalizationCache: {
            hits,
            misses,
            evictions: Number(normalizationStats?.evictions) || 0,
            entries: Number(normalizationStats?.entries) || 0,
            ttlMs: Number(normalizationStats?.ttlMs) || 0,
            // Hit ratio of the #894 TTL cache; null until the first lookup so
            // an idle server never reports a misleading 0 (or NaN).
            hitRatio: lookups > 0 ? hits / lookups : null,
        },
        failoverTrailStore: {
            entries: Number(failoverTrailStore?.entries) || 0,
            historyMax: Number(failoverTrailStore?.historyMax) || 0,
        },
    };
}

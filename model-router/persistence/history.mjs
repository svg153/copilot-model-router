// Issue #786: append-only routing-change history + in-memory per-router
// metrics for the loopback server. The history only ever grows by appending
// (one entry per landed mutation) and is bounded by rotation: once it exceeds
// `max` entries the oldest ones are dropped, so a long-lived server can never
// accumulate an unbounded log in memory. The metrics are plain counters
// (applyOk / applyFail / importOk / undoOk) kept per router name plus a
// totals bucket; `undoOk` is totals-only because an undo restores the whole
// routers folder and has no single router identity. Issue #798 bounds the
// per-router map too: `forget(name)` prunes a deleted router's bucket and a
// least-recently-used cap (default ROUTER_METRICS_MAX_ROUTERS) evicts the
// stalest bucket when more router names are recorded than the cap allows.
//
// This module is pure state — no I/O, no HTTP, no secrets. The server wires
// one instance per process (server.mjs) and the routes append/record on every
// landed mutation; GET /routers/metrics serves a read-only snapshot.
//
// Issue #814: the per-router cap is env-overridable via
// ROUTER_METRICS_MAX_ROUTERS, following the #751 pattern (resolveRateLimitPerMin).

import { readEnv } from "../routing/env.mjs";

/** Default rotation bound: the history keeps at most this many entries. */
export const ROUTING_HISTORY_MAX = 50;

/**
 * Issue #798: cap on the per-router metrics map. Beyond this many router
 * names the least-recently-used bucket is evicted, mirroring the history's
 * rotation bound so deleting/creating routers cannot grow memory forever.
 */
export const ROUTER_METRICS_MAX_ROUTERS = 200;

/**
 * Issue #814: resolve the effective per-router map cap. A numeric deps
 * override (tests, future tuning) wins when it is a positive integer;
 * otherwise ROUTER_METRICS_MAX_ROUTERS is parsed from the env, falling back
 * to the default for missing/invalid/non-positive values — with a one-line
 * console warning, so an invalid env value can never silently shrink or
 * disable the memory bound (same pattern as http.mjs resolveRateLimitPerMin,
 * #751). There is no kill-switch here: the cap is pure memory hardening.
 */
export function resolveRouterMetricsMaxRouters(override) {
    if (typeof override === "number" && Number.isInteger(override) && override > 0) {
        return override;
    }
    const parsed = Number.parseInt(readEnv("ROUTER_METRICS_MAX_ROUTERS"), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
    }
    console.warn(
        `[model-router] warning: ROUTER_METRICS_MAX_ROUTERS is not a positive integer; using ${ROUTER_METRICS_MAX_ROUTERS}.`
    );
    return ROUTER_METRICS_MAX_ROUTERS;
}

/** Closed set of metric kinds the server records (issue #786 spec). */
export const ROUTER_METRIC_KINDS = Object.freeze(["applyOk", "applyFail", "importOk", "undoOk"]);

/** Per-router buckets only carry these kinds; undoOk stays totals-only. */
const PER_ROUTER_KINDS = Object.freeze(["applyOk", "applyFail", "importOk"]);

/**
 * Builds a routing history + metrics tracker.
 *
 * @param {object}  [options]
 * @param {number}  [options.max=ROUTING_HISTORY_MAX]  rotation bound (positive integer)
 * @param {number}  [options.maxRouters=ROUTER_METRICS_MAX_ROUTERS] per-router map cap (positive integer)
 * @returns {{
 *   append: (entry: { event: string, router?: string }) => void,
 *   record: (kind: string, router?: string) => void,
 *   forget: (router: string) => void,
 *   seed: (entries: Array<{ at?: string, event?: string, router?: string }>) => number,
 *   snapshot: () => { history: object[], metrics: { totals: object, routers: object } }
 * }}
 */
export function createRoutingHistory({ max = ROUTING_HISTORY_MAX, maxRouters = resolveRouterMetricsMaxRouters() } = {}) {
    if (!Number.isInteger(max) || max < 1) {
        throw new TypeError("routing history max must be a positive integer");
    }
    if (!Number.isInteger(maxRouters) || maxRouters < 1) {
        throw new TypeError("routing history maxRouters must be a positive integer");
    }
    /** @type {{ at: string, event: string, router: string }[]} */
    const entries = [];
    /** @type {Map<string, { applyOk: number, applyFail: number, importOk: number }>} */
    const perRouter = new Map();
    const totals = { applyOk: 0, applyFail: 0, importOk: 0, undoOk: 0 };

    /**
     * Appends one entry (append-only) and rotates the oldest ones away once
     * the bound is exceeded. Only successful mutations are recorded: a failed
     * request never changed routing, so it belongs to the metrics, not here.
     */
    function append({ event, router = "" }) {
        entries.push({
            at: new Date().toISOString(),
            event: String(event ?? ""),
            router: String(router ?? ""),
        });
        while (entries.length > max) entries.shift();
    }

    /**
     * Increments one metric counter. `router` keys the per-router bucket
     * ("" records the total only); an unknown kind is a programming error and
     * throws so the closed set stays honest.
     */
    function record(kind, router = "") {
        if (!ROUTER_METRIC_KINDS.includes(kind)) {
            throw new TypeError(`unknown router metric kind: ${String(kind)}`);
        }
        totals[kind] += 1;
        const name = String(router ?? "");
        if (name && PER_ROUTER_KINDS.includes(kind)) {
            let bucket = perRouter.get(name);
            if (bucket) {
                // Issue #798: recording touches the bucket and moves it to the
                // most-recently-used end of the Map, so eviction is LRU.
                perRouter.delete(name);
                perRouter.set(name, bucket);
            } else {
                bucket = { applyOk: 0, applyFail: 0, importOk: 0 };
                // Issue #798: bounded map — evict the least-recently-used
                // bucket (the Map's first key) before growing past the cap.
                while (perRouter.size >= maxRouters) {
                    const lru = perRouter.keys().next().value;
                    perRouter.delete(lru);
                }
                perRouter.set(name, bucket);
            }
            bucket[kind] += 1;
        }
    }

    /**
     * Issue #898: seeds the log from previously persisted entries so the
     * history survives a server restart (persistence/history-store.mjs calls
     * this from its restore step). Entries are re-sanitized exactly like
     * `append` — only the three string fields survive, timestamps are kept
     * verbatim — and the rotation bound is applied afterwards, so a bloated or
     * tampered file can never grow the log past `max`. Invalid items are
     * skipped, never thrown: a corrupt seed degrades to fewer entries.
     *
     * @param {Array<{ at?: unknown, event?: unknown, router?: unknown }>} persisted
     * @returns {number} how many entries survived sanitization + rotation
     */
    function seed(persisted) {
        if (!Array.isArray(persisted)) return 0;
        let kept = 0;
        for (const entry of persisted) {
            if (!entry || typeof entry !== "object") continue;
            entries.push({
                at: typeof entry.at === "string" && entry.at.length > 0 ? entry.at : new Date().toISOString(),
                event: String(entry.event ?? ""),
                router: String(entry.router ?? ""),
            });
            kept += 1;
        }
        while (entries.length > max) entries.shift();
        return kept;
    }

    /**
     * Issue #798: drops one router's bucket. The delete route calls this after
     * a landed mutation so removing a router prunes its metrics immediately;
     * forgetting an unknown name is a harmless no-op.
     */
    function forget(router = "") {
        perRouter.delete(String(router ?? ""));
    }

    /**
     * Read-only snapshot (fresh copies end to end): callers of the endpoint
     * can never mutate the live history or counters through it.
     */
    function snapshot() {
        return {
            history: entries.map((entry) => ({ ...entry })),
            metrics: {
                totals: { ...totals },
                routers: Object.fromEntries(
                    [...perRouter.entries()].map(([name, bucket]) => [name, { ...bucket }])
                ),
            },
        };
    }

    return { append, record, forget, seed, snapshot };
}

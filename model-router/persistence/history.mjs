// Issue #786: append-only routing-change history + in-memory per-router
// metrics for the loopback server. The history only ever grows by appending
// (one entry per landed mutation) and is bounded by rotation: once it exceeds
// `max` entries the oldest ones are dropped, so a long-lived server can never
// accumulate an unbounded log in memory. The metrics are plain counters
// (applyOk / applyFail / importOk / undoOk) kept per router name plus a
// totals bucket; `undoOk` is totals-only because an undo restores the whole
// routers folder and has no single router identity.
//
// This module is pure state — no I/O, no HTTP, no secrets. The server wires
// one instance per process (server.mjs) and the routes append/record on every
// landed mutation; GET /routers/metrics serves a read-only snapshot.

/** Default rotation bound: the history keeps at most this many entries. */
export const ROUTING_HISTORY_MAX = 50;

/** Closed set of metric kinds the server records (issue #786 spec). */
export const ROUTER_METRIC_KINDS = Object.freeze(["applyOk", "applyFail", "importOk", "undoOk"]);

/** Per-router buckets only carry these kinds; undoOk stays totals-only. */
const PER_ROUTER_KINDS = Object.freeze(["applyOk", "applyFail", "importOk"]);

/**
 * Builds a routing history + metrics tracker.
 *
 * @param {object}  [options]
 * @param {number}  [options.max=ROUTING_HISTORY_MAX]  rotation bound (positive integer)
 * @returns {{
 *   append: (entry: { event: string, router?: string }) => void,
 *   record: (kind: string, router?: string) => void,
 *   snapshot: () => { history: object[], metrics: { totals: object, routers: object } }
 * }}
 */
export function createRoutingHistory({ max = ROUTING_HISTORY_MAX } = {}) {
    if (!Number.isInteger(max) || max < 1) {
        throw new TypeError("routing history max must be a positive integer");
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
            if (!bucket) {
                bucket = { applyOk: 0, applyFail: 0, importOk: 0 };
                perRouter.set(name, bucket);
            }
            bucket[kind] += 1;
        }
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

    return { append, record, snapshot };
}

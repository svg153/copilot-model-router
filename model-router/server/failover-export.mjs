// Issue #891: offline JSON export of the failover trail and the bounded
// history, served by GET /failover/export (server/routes/routers-read.mjs).
//
// The export composes three already-sanitized sources — nothing here touches
// raw provider data:
//   - `lastTrail`: the trail of the latest routerDecide decision, normalized
//     by renderer/failover-trail.mjs (the `error` field of every attempt is
//     always dropped, so no provider response text ever leaves the machine);
//   - `trails`: the bounded in-memory trail history of failover-trail-store.mjs
//     (rotation cap FAILOVER_TRAIL_HISTORY_MAX, same pattern as #786);
//   - `latencies` (issue #919): the bounded snapshot of the optional
//     latency-probe measurements (empty until MODEL_ROUTER_LATENCY_PROBE runs
//     a probe; never provider response text, only { model, latencyMs });
//   - `history`: the persisted routing-change history (persistence/history.mjs
//     + history-store.mjs, issue #898) via its read-only snapshot — only the
//     { at, event, router } string triples survive there too.
//
// Hard rules pinned here:
//   - `limit` query parameter: empty/absent → FAILOVER_EXPORT_DEFAULT_LIMIT;
//     anything else must be a positive integer (curated ClientError
//     `failover-export-bad-limit`, never an echo of the input) and is clamped
//     to FAILOVER_EXPORT_MAX_LIMIT.
//   - Size cap: the serialized payload must stay under FAILOVER_EXPORT_MAX_BYTES;
//     oldest trail entries are dropped until it fits, and a payload that cannot
//     fit even with an empty trail history is a curated ClientError
//     (`failover-export-too-large`), never a truncated or oversized body.
//   - Pure module: no HTTP, no disk I/O, no secrets; node:test pins it directly.

import { ClientError } from "../routing.mjs";
import { lastFailoverTrail, failoverTrailHistory, failoverLatencySnapshot } from "../failover-trail-store.mjs";

/** Default number of history entries the export keeps (per source). */
export const FAILOVER_EXPORT_DEFAULT_LIMIT = 50;
/** Hard clamp on the `limit` parameter — the store itself is bounded too. */
export const FAILOVER_EXPORT_MAX_LIMIT = 200;
/** Serialized-payload size cap (bytes, UTF-8): 128 KB is generous for offline analysis. */
export const FAILOVER_EXPORT_MAX_BYTES = 131072;

/**
 * Build the export payload. Throws curated ClientErrors for an invalid
 * `limit` and for a payload that cannot fit under `maxBytes`.
 *
 * @param {object} [options]
 * @param {string | number | null} [options.limit] raw `limit` query value (empty/absent → default)
 * @param {{ snapshot: () => { history: object[] } }} [options.routingHistory] routing history store (#786/#898); omitted → empty history
 * @param {number} [options.maxBytes=FAILOVER_EXPORT_MAX_BYTES] size cap (tests inject a smaller one)
 * @param {() => string} [options.now] ISO timestamp source (tests inject a fixed clock)
 * @returns {{ exportedAt: string, lastTrail: object | null, trails: object[], latencies: Array<{ model: string, latencyMs: number }>, history: object[], limit: number }}
 */
export function buildFailoverExport({ limit, routingHistory, maxBytes = FAILOVER_EXPORT_MAX_BYTES, now = () => new Date().toISOString() } = {}) {
    let effectiveLimit = FAILOVER_EXPORT_DEFAULT_LIMIT;
    if (limit !== undefined && limit !== null && limit !== "") {
        const parsed = typeof limit === "number" ? limit : Number(String(limit).trim());
        if (!Number.isInteger(parsed) || parsed < 1) {
            throw new ClientError(
                "El parámetro limit debe ser un entero positivo.",
                "failover-export-bad-limit"
            );
        }
        effectiveLimit = Math.min(parsed, FAILOVER_EXPORT_MAX_LIMIT);
    }

    let trails = failoverTrailHistory().slice(-effectiveLimit);
    const routing = routingHistory ? routingHistory.snapshot().history.slice(-effectiveLimit) : [];
    const last = lastFailoverTrail();
    // Issue #919: opt-in latency-probe measurements (empty until a probe ran;
    // bounded by LATENCY_SNAPSHOT_MAX, same rotation pattern as the trails).
    let latencies = failoverLatencySnapshot().slice(-effectiveLimit);

    let payload = { exportedAt: now(), lastTrail: last, trails, latencies, history: routing, limit: effectiveLimit };
    let text = JSON.stringify(payload);
    // Size cap: drop the oldest trail entries until the payload fits (issue
    // #919: latencies trim in lockstep so a trail-less payload can still fit).
    while (Buffer.byteLength(text, "utf8") > maxBytes && (trails.length > 0 || latencies.length > 0)) {
        trails = trails.slice(1);
        latencies = latencies.slice(1);
        payload = { ...payload, trails, latencies };
        text = JSON.stringify(payload);
    }
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
        throw new ClientError(
            "El export del failover trail supera el límite de tamaño permitido.",
            "failover-export-too-large"
        );
    }
    return payload;
}

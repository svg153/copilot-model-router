// Issue #889: process-wide in-memory store holding the failover trail of the
// LAST routerDecide decision, so the root document route (server/routes/meta.mjs)
// can inject it into renderHtml as `options.failoverTrail` and the canvas
// «Failover trail» section shows real attempts instead of permanent «n/a».
//
// Producer: workflow.mjs (routerDecide) records the trail right after the
// decide delegation call — success and unparseable-answer paths alike (issue
// #876 already keeps servedBy/fallbackUsed on the failure path; the trail now
// joins them). Consumer: the "/" route reads it on every render. Scope is one
// server process: the trail is observability of the last decision, never a
// persistence contract, and nothing here is written to disk.
//
// Sanitization is delegated to the single source of truth
// (renderer/failover-trail.mjs normalizeFailoverTrail): only non-empty trimmed
// servedBy/fallbackUsed/attempts survive and the `error` field of every
// attempt is ALWAYS dropped — provider response text must never reach the UI.

import { normalizeFailoverTrail } from "./renderer/failover-trail.mjs";

// Issue #891: bounded trail history for the offline JSON export. Every
// recorded decision appends one { at, trail } entry and the oldest ones are
// rotated away past FAILOVER_TRAIL_HISTORY_MAX, mirroring the rotation bound
// of persistence/history.mjs (#786) — the export can never grow unbounded
// and the store stays pure in-memory state like the last-trail slot above.
/** Rotation bound: the trail history keeps at most this many entries. */
export const FAILOVER_TRAIL_HISTORY_MAX = 50;

/** @type {{ servedBy: string | null, fallbackUsed: boolean | null, attempts: Array<{ model: string, outcome: string }> | null } | null} */
let lastTrail = null;
/** @type {Array<{ at: string, trail: { servedBy: string | null, fallbackUsed: boolean | null, attempts: Array<{ model: string, outcome: string }> | null } }>} */
let trailHistory = [];

/**
 * Record the trail of the latest routerDecide decision. Malformed input
 * normalizes to all-null fields (the canvas then renders «n/a» rows) rather
 * than throwing. The normalized trail also joins the bounded history (issue
 * #891) with a UTC timestamp, so GET /failover/export can serve it offline.
 *
 * @param {unknown} raw trail in the runWithFailover shape ({ servedBy, fallbackUsed, attempts })
 * @returns {typeof lastTrail} the normalized trail now stored
 */
export function recordFailoverTrail(raw) {
    lastTrail = normalizeFailoverTrail(raw);
    trailHistory.push({ at: new Date().toISOString(), trail: { ...lastTrail, attempts: lastTrail.attempts ? [...lastTrail.attempts] : null } });
    while (trailHistory.length > FAILOVER_TRAIL_HISTORY_MAX) trailHistory.shift();
    return lastTrail;
}

/**
 * The trail of the last recorded routerDecide decision, or null when no
 * decision has been reported yet (the canvas renders «n/a» rows).
 *
 * @returns {typeof lastTrail}
 */
export function lastFailoverTrail() {
    return lastTrail;
}

/**
 * Issue #891: bounded history of recorded trails, oldest first — fresh
 * copies end to end so callers (the export endpoint) can never mutate the
 * live store. Each entry is `{ at, trail }` with the same sanitized shape as
 * `lastFailoverTrail()`.
 *
 * @returns {Array<{ at: string, trail: { servedBy: string | null, fallbackUsed: boolean | null, attempts: Array<{ model: string, outcome: string }> | null } }>}
 */
export function failoverTrailHistory() {
    return trailHistory.map((entry) => ({
        at: entry.at,
        trail: { ...entry.trail, attempts: entry.trail.attempts ? entry.trail.attempts.map((a) => ({ ...a })) : null },
    }));
}

/**
 * Issue #918: number of bounded history entries currently held (observability
 * for GET /diagnostics); no copies, just the live size.
 *
 * @returns {number}
 */
export function failoverTrailSize() {
    return trailHistory.length;
}

/** Test-only: drop the stored trail and history so cases start from the «n/a» state. */
export function resetFailoverTrailStore() {
    lastTrail = null;
    trailHistory = [];
}

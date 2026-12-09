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

/** @type {{ servedBy: string | null, fallbackUsed: boolean | null, attempts: Array<{ model: string, outcome: string }> | null } | null} */
let lastTrail = null;

/**
 * Record the trail of the latest routerDecide decision. Malformed input
 * normalizes to all-null fields (the canvas then renders «n/a» rows) rather
 * than throwing.
 *
 * @param {unknown} raw trail in the runWithFailover shape ({ servedBy, fallbackUsed, attempts })
 * @returns {typeof lastTrail} the normalized trail now stored
 */
export function recordFailoverTrail(raw) {
    lastTrail = normalizeFailoverTrail(raw);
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

/** Test-only: drop the stored trail so cases start from the «n/a» state. */
export function resetFailoverTrailStore() {
    lastTrail = null;
}

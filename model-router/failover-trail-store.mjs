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

// Issue #919: bounded snapshot of the latest latency-probe measurements, so
// GET /failover/export (server/failover-export.mjs) can expose them next to
// the trails. Same pure in-memory + bounded pattern as the trail history:
// the probe never writes to disk and never blocks the main response.
/** Rotation bound: the latency snapshot keeps at most this many entries. */
export const LATENCY_SNAPSHOT_MAX = 50;

/** @type {{ servedBy: string | null, fallbackUsed: boolean | null, attempts: Array<{ model: string, outcome: string }> | null } | null} */
let lastTrail = null;
/** @type {Array<{ at: string, trail: { servedBy: string | null, fallbackUsed: boolean | null, attempts: Array<{ model: string, outcome: string }> | null } }>} */
let trailHistory = [];
/** @type {Array<{ model: string, latencyMs: number }>} */
let latencySnapshot = [];
// Issue #961: optional persistence sink. server.mjs registers a
// createLatencyHistoryStore().record so every probe run also lands on disk;
// the store itself stays pure in-memory (tests and library users never touch
// the file system unless they opt in).
/** @type {((entries: Array<{ model: string, latencyMs: number }>) => void) | null} */
let latencyHistorySink = null;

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
    latencySnapshot = [];
    // Issue #961: the sink is process-wide wiring, so a test reset must clear
    // it too — otherwise a store registered by a previous case keeps recording
    // into the next one.
    latencyHistorySink = null;
}

// --- Issue #919: latency snapshot (opt-in probe measurements) ----------------

/**
 * Record the latest latency-probe measurements, replacing the previous
 * snapshot. Entries that are not `{ model: non-empty string, latencyMs:
 * finite number >= 0 }` are dropped rather than stored; the snapshot is
 * bounded by LATENCY_SNAPSHOT_MAX (latest entries win).
 *
 * @param {Array<{ model: string, latencyMs: number }>} entries probe results
 * @returns {Array<{ model: string, latencyMs: number }>} fresh copy of the stored snapshot
 */
export function recordLatencySnapshot(entries) {
    const normalized = (Array.isArray(entries) ? entries : [])
        .filter((entry) => entry
            && typeof entry.model === "string" && entry.model.trim() !== ""
            && typeof entry.latencyMs === "number" && Number.isFinite(entry.latencyMs) && entry.latencyMs >= 0)
        .map((entry) => ({ model: entry.model.trim(), latencyMs: entry.latencyMs }));
    latencySnapshot = normalized.slice(-LATENCY_SNAPSHOT_MAX);
    // Issue #961: hand the sanitized entries to the persistence sink (when one
    // is registered) so the capped on-disk ring survives restarts. A throwing
    // sink must never break the probe recording: durability is best effort.
    if (latencyHistorySink) {
        try {
            latencyHistorySink(normalized.map((entry) => ({ ...entry })));
        } catch {
            // Best effort: the in-memory snapshot already holds the run.
        }
    }
    return failoverLatencySnapshot();
}

/**
 * Issue #961: register (or clear, with null) the persistence sink that
 * recordLatencySnapshot feeds after sanitization. server.mjs wires the
 * production createLatencyHistoryStore(); tests keep the default (no sink) so
 * nothing touches the file system unless they opt in.
 *
 * @param {((entries: Array<{ model: string, latencyMs: number }>) => void) | null} fn
 */
export function setLatencyHistorySink(fn) {
    latencyHistorySink = typeof fn === "function" ? fn : null;
}

/**
 * Fresh copy of the bounded latency snapshot (issue #919), so callers (the
 * export endpoint) can never mutate the live store. Empty until a probe runs.
 *
 * @returns {Array<{ model: string, latencyMs: number }>}
 */
export function failoverLatencySnapshot() {
    return latencySnapshot.map((entry) => ({ ...entry }));
}

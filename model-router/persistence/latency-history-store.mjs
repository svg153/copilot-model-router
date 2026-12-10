// Issue #961: disk-backed latency-probe sample history. The latency probe
// (#919) records its measurements in the bounded in-memory snapshot of
// failover-trail-store.mjs, which dies with the process; this module wraps
// that recording with durability so the samples survive a server restart:
// every recorded probe run appends one `{ at, model, latencyMs }` sample per
// model in memory AND schedules an atomic rewrite of `latency-history.json`
// (the same writeAtomic tmp+rename path routing.json uses, #127/#164), and
// `restore()` re-seeds the ring from disk at boot. The comparator
// (GET /compare/models, #943) reads the restored ring to compute the
// per-model trend column.
//
// Design contract (mirrors persistence/history-store.mjs, #898):
//
// - Cap: the persisted ring keeps at most `resolveLatencyHistoryMaxSamples()`
//   samples (default LATENCY_HISTORY_MAX_SAMPLES = 500, env-overridable via
//   MODEL_ROUTER_LATENCY_HISTORY_MAX, #814/#751 resolution pattern). Past the
//   cap the oldest samples are dropped FIFO — the bound applies in memory AND
//   on disk, so a restart can never resurrect an unbounded ring.
//
// - Sanitization (failover-trail style): samples only ever carry
//   `{ at, model, latencyMs }` — a string pair plus a finite number >= 0. No
//   provider response text, no error messages, no paths: `record` drops any
//   entry outside that whitelist and the restore loader DROPS any field
//   outside it too, so a hand-edited or tampered file can never smuggle raw
//   text back into the snapshot.
//
// - Corruption tolerance: an unparsable file (or one whose shape is not
//   `{ version, samples[] }`) is copied to `latency-history.json.corrupt`
//   (the #843 quarantine pattern) and the ring starts empty — never a crash,
//   never a 500. Individually malformed samples inside an otherwise valid
//   file are dropped silently.
//
// - Best effort: a failed persist (disk full, transient Windows EPERM when a
//   second server instance shares the data dir, permission denied) degrades to
//   a generic console warning; it NEVER breaks the probe that triggered it and
//   NEVER reaches the server error channel — the in-memory ring keeps working.

import { readFile } from "node:fs/promises";

import { readEnv } from "../routing/env.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { LATENCY_HISTORY_FILE } from "./paths.mjs";

/** Default persisted-ring bound: at most this many samples survive on disk. */
export const LATENCY_HISTORY_MAX_SAMPLES = 500;

/**
 * Issue #961: resolve the effective persisted-ring cap. A numeric override
 * (tests, future tuning) wins when it is a positive integer; otherwise
 * MODEL_ROUTER_LATENCY_HISTORY_MAX is parsed from the env, falling back to
 * the default for missing/invalid/non-positive values — with a one-line
 * console warning, so an invalid env value can never silently shrink the
 * bound (same pattern as resolveRoutingHistoryMaxEntries, #898).
 *
 * @param {number} [override]
 * @returns {number} positive integer cap
 */
export function resolveLatencyHistoryMaxSamples(override) {
    if (typeof override === "number" && Number.isInteger(override) && override > 0) {
        return override;
    }
    const parsed = Number.parseInt(readEnv("MODEL_ROUTER_LATENCY_HISTORY_MAX"), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
    }
    console.warn(
        `[model-router] warning: MODEL_ROUTER_LATENCY_HISTORY_MAX is not a positive integer; using ${LATENCY_HISTORY_MAX_SAMPLES}.`
    );
    return LATENCY_HISTORY_MAX_SAMPLES;
}

/**
 * Sanitizes one candidate sample into the whitelisted `{ at, model,
 * latencyMs }` shape. Anything else (extra fields such as raw error text,
 * empty models, non-finite or negative latencies, non-object items) resolves
 * to null and is dropped by the caller.
 *
 * @param {unknown} candidate
 * @param {() => string} now ISO timestamp source for a missing/invalid `at`
 * @returns {{ at: string, model: string, latencyMs: number } | null}
 */
function sanitizeSample(candidate, now) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const { at, model, latencyMs } = /** @type {any} */ (candidate);
    if (typeof model !== "string" || model.trim() === "") return null;
    if (typeof latencyMs !== "number" || !Number.isFinite(latencyMs) || latencyMs < 0) return null;
    return {
        at: typeof at === "string" && at !== "" ? at : now(),
        model: model.trim(),
        latencyMs,
    };
}

/**
 * Builds the persisted latency-probe sample history.
 *
 * @param {object} [options]
 * @param {number} [options.max=resolveLatencyHistoryMaxSamples()] persisted-ring cap (positive integer)
 * @param {string} [options.file=LATENCY_HISTORY_FILE] target JSON file (tests inject a throwaway path)
 * @param {() => string} [options.now] ISO timestamp source (tests inject a fixed clock)
 * @returns {{
 *   record: (samples: Array<{ model: string, latencyMs: number }>) => number,
 *   snapshot: () => Array<{ at: string, model: string, latencyMs: number }>,
 *   size: () => number,
 *   restore: () => Promise<number>,
 *   flush: () => Promise<void>
 * }}
 */
export function createLatencyHistoryStore({ max, file = LATENCY_HISTORY_FILE, now = () => new Date().toISOString() } = {}) {
    const resolvedMax = resolveLatencyHistoryMaxSamples(max);
    /** Quarantine path always sits next to the injected/target file. */
    const corruptFile = `${file}.corrupt`;
    /** @type {Array<{ at: string, model: string, latencyMs: number }>} */
    const samples = [];
    /** Serialized persist chain: recordings queue behind each other so two
     *  concurrent probe runs can never interleave two writeAtomic runs. */
    let pending = Promise.resolve();

    /** Queues one atomic rewrite of the whole (already capped) ring. */
    function schedulePersist() {
        pending = pending
            .then(async () => {
                await writeAtomic(file, `${JSON.stringify({ version: 1, samples: snapshot() }, null, 2)}\n`);
            })
            .catch((error) => {
                // Best-effort durability: the probe measurement already landed
                // in memory, so a persist failure must never surface as an HTTP
                // error nor reach the server error channel. The console line
                // stays generic (no paths, no provider text); the in-memory
                // ring keeps working.
                console.warn(
                    `[model-router] warning: latency history persist failed (${/** @type {any} */ (error)?.code ?? "unknown"}); the in-memory ring keeps working.`
                );
            });
        return pending;
    }

    /**
     * Records one probe run: each valid `{ model, latencyMs }` sample becomes
     * a timestamped entry and the FIFO rotation drops the oldest ones past the
     * cap. Malformed entries are dropped silently, never thrown.
     *
     * @param {Array<{ model: string, latencyMs: number }>} entries probe results
     * @returns {number} how many samples survived sanitization this run
     */
    function record(entries) {
        const stamp = now();
        let kept = 0;
        for (const entry of Array.isArray(entries) ? entries : []) {
            const sample = sanitizeSample(entry, () => stamp);
            if (!sample) continue;
            samples.push(sample);
            kept += 1;
        }
        while (samples.length > resolvedMax) samples.shift();
        if (kept > 0) schedulePersist();
        return kept;
    }

    /**
     * Read-only snapshot (fresh copies end to end): callers of the endpoint
     * can never mutate the live ring through it. Oldest first.
     *
     * @returns {Array<{ at: string, model: string, latencyMs: number }>}
     */
    function snapshot() {
        return samples.map((sample) => ({ ...sample }));
    }

    /** Number of samples currently held (no copies, just the live size). */
    function size() {
        return samples.length;
    }

    /**
     * Restores the ring from disk (server boot). Returns how many samples were
     * re-seeded. A missing file is the normal first-boot case (0 samples); a
     * corrupt one is quarantined to `.corrupt` and the ring starts empty.
     *
     * @returns {Promise<number>} samples restored
     */
    async function restore() {
        let rawText;
        try {
            rawText = await readFile(file, "utf8");
        } catch (error) {
            if (/** @type {any} */ (error)?.code === "ENOENT") return 0;
            // Unreadable for any other reason: degrade to empty, never crash boot.
            console.warn(
                `[model-router] warning: latency history could not be read (${/** @type {any} */ (error)?.code ?? "unknown"}); starting with an empty ring.`
            );
            return 0;
        }
        /** @type {unknown} */
        let parsed = null;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            parsed = null;
        }
        if (parsed === null || typeof parsed !== "object" || !Array.isArray(/** @type {any} */ (parsed).samples)) {
            // Corrupt file (#843 pattern): keep an inspectable copy before the
            // next rewrite overwrites it, then start empty.
            await writeAtomic(corruptFile, rawText).catch(() => {});
            console.warn("[model-router] warning: latency history file is corrupt; quarantined and starting with an empty ring.");
            return 0;
        }
        const stamp = now();
        const before = samples.length;
        for (const entry of /** @type {any[]} */ (/** @type {any} */ (parsed).samples)) {
            const sample = sanitizeSample(entry, () => stamp);
            if (!sample) continue;
            samples.push(sample);
        }
        // Rotation bound applied after seeding, so a bloated or tampered file
        // can never grow the ring past the cap.
        while (samples.length > resolvedMax) samples.shift();
        return samples.length - before;
    }

    /** Resolves once every queued persist has settled (success or recorded failure). */
    function flush() {
        return pending;
    }

    return { record, snapshot, size, restore, flush };
}

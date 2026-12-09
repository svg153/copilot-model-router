// Issue #898: disk-backed routing decision history. persistence/history.mjs
// keeps the append-only log purely in memory (issue #821 documented that as
// volatile by design); this module wraps it with durability so the log
// survives a server restart: every landed mutation appends in memory AND
// schedules an atomic rewrite of `routing-history.json` (the same
// writeAtomic tmp+rename path routing.json uses, #127/#164), and `restore()`
// re-seeds the log from disk at boot.
//
// Design contract:
//
// - Cap: the persisted log keeps at most `resolveRoutingHistoryMaxEntries()`
//   entries (default ROUTING_HISTORY_MAX_ENTRIES = 500, env-overridable via
//   ROUTING_HISTORY_MAX_ENTRIES, #814/#751 resolution pattern). Past the cap
//   the oldest entries are dropped FIFO — the bound applies in memory AND on
//   disk, so a restart can never resurrect an unbounded log.
//
// - Sanitization (failover-trail style): entries only ever carry
//   `{ at, event, router }` — three strings. No provider response text, no
//   error messages, no paths: `append` stringifies what it is given and the
//   restore loader DROPS any field outside that whitelist, so a hand-edited or
//   tampered file can never smuggle raw error text back into the snapshot.
//
// - Corruption tolerance: an unparsable file (or one whose shape is not
//   `{ version, entries[] }`) is copied to `routing-history.json.corrupt`
//   (the #843 quarantine pattern) and the log starts empty — never a crash,
//   never a 500. Individually malformed entries inside an otherwise valid
//   file are dropped silently.
//
// - Best effort: a failed persist (disk full, transient Windows EPERM when a
//   second server instance shares the data dir, permission denied) degrades to
//   a generic console warning; it NEVER breaks the landed mutation that
//   triggered it, NEVER reaches the server error channel (a durability hiccup
//   is not a request failure), and the in-memory log keeps working.
//
// Metrics counters (applyOk/applyFail/importOk/undoOk) stay in-memory only —
// this module persists the decision log, not the counters.

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { readEnv } from "../routing/env.mjs";
import { createRoutingHistory } from "./history.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { ROUTING_HISTORY_FILE } from "./paths.mjs";

/** Default persisted-log bound: at most this many entries survive on disk. */
export const ROUTING_HISTORY_MAX_ENTRIES = 500;

/**
 * Issue #898: resolve the effective persisted-log cap. A numeric deps
 * override (tests, future tuning) wins when it is a positive integer;
 * otherwise ROUTING_HISTORY_MAX_ENTRIES is parsed from the env, falling back
 * to the default for missing/invalid/non-positive values — with a one-line
 * console warning, so an invalid env value can never silently shrink the
 * bound (same pattern as resolveRouterMetricsMaxRouters, #814).
 *
 * @param {number} [override]
 * @returns {number} positive integer cap
 */
export function resolveRoutingHistoryMaxEntries(override) {
    if (typeof override === "number" && Number.isInteger(override) && override > 0) {
        return override;
    }
    const parsed = Number.parseInt(readEnv("ROUTING_HISTORY_MAX_ENTRIES"), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
    }
    console.warn(
        `[model-router] warning: ROUTING_HISTORY_MAX_ENTRIES is not a positive integer; using ${ROUTING_HISTORY_MAX_ENTRIES}.`
    );
    return ROUTING_HISTORY_MAX_ENTRIES;
}

/**
 * Sanitizes a parsed file payload into whitelisted entries. Only
 * `{ at, event, router }` string triples survive; anything else (extra fields
 * such as raw error text, non-string values, non-object items) is dropped.
 *
 * @param {unknown} parsed the JSON.parse result of the history file
 * @returns {Array<{ at: string, event: string, router: string }>}
 */
function sanitizeEntries(parsed) {
    const parsedAny = /** @type {any} */ (parsed);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsedAny.entries)) {
        return [];
    }
    /** @type {Array<{ at: string, event: string, router: string }>} */
    const out = [];
    for (const entry of /** @type {any[]} */ (parsedAny.entries)) {
        if (!entry || typeof entry !== "object") continue;
        const { at, event, router } = entry;
        if (typeof at !== "string" || typeof event !== "string" || typeof router !== "string") continue;
        out.push({ at, event, router });
    }
    return out;
}

/**
 * Builds the persisted routing decision history. The returned object is a
 * drop-in replacement for createRoutingHistory's (append/record/forget/
 * snapshot) plus `restore()` (boot) and `flush()` (tests/teardown).
 *
 * @param {object} [options]
 * @param {number} [options.max=resolveRoutingHistoryMaxEntries()] persisted-log cap (positive integer)
 * @param {string} [options.file=ROUTING_HISTORY_FILE] target JSON file (tests inject a throwaway path)
 * @returns {{
 *   append: (entry: { event: string, router?: string }) => void,
 *   record: (kind: string, router?: string) => void,
 *   forget: (router: string) => void,
 *   snapshot: () => object,
 *   restore: () => Promise<number>,
 *   flush: () => Promise<void>
 * }}
 */
export function createPersistentRoutingHistory({ max, file = ROUTING_HISTORY_FILE } = {}) {
    const resolvedMax = resolveRoutingHistoryMaxEntries(max);
    /** Quarantine path always sits next to the injected/target file. */
    const corruptFile = `${file}.corrupt`;
    const inner = createRoutingHistory({ max: resolvedMax });
    /** Serialized persist chain: appends queue behind each other so two
     *  concurrent mutations can never interleave two writeAtomic runs. */
    let pending = Promise.resolve();

    /** Queues one atomic rewrite of the whole (already capped) log. */
    function schedulePersist() {
        pending = pending
            .then(async () => {
                const { history } = inner.snapshot();
                await writeAtomic(file, `${JSON.stringify({ version: 1, entries: history }, null, 2)}\n`);
            })
            .catch((error) => {
                // Best-effort durability: the mutation already landed on disk
                // (routing.json / routers/), so a history write failure must
                // never surface as an HTTP error nor reach the server error
                // channel — a durability hiccup (disk full, transient Windows
                // EPERM when a second server shares the data dir) is not a
                // request failure. The console line stays generic; the
                // in-memory log keeps working.
                console.warn(
                    `[model-router] warning: routing history persist failed (${/** @type {any} */ (error)?.code ?? "unknown"}); the in-memory log keeps working.`
                );
            });
        return pending;
    }

    /**
     * Restores the log from disk (server boot). Returns how many entries were
     * re-seeded. A missing file is the normal first-boot case (0 entries); a
     * corrupt one is quarantined to `.corrupt` and the log starts empty.
     *
     * @returns {Promise<number>} entries restored
     */
    async function restore() {
        let rawText;
        try {
            rawText = await readFile(file, "utf8");
        } catch (error) {
            if (/** @type {any} */ (error)?.code === "ENOENT") return 0;
            // Unreadable for any other reason: degrade to empty, never crash boot.
            console.warn(
                `[model-router] warning: routing history could not be read (${/** @type {any} */ (error)?.code ?? "unknown"}); starting with an empty log.`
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
        if (parsed === null || typeof parsed !== "object" || !Array.isArray(/** @type {any} */ (parsed).entries)) {
            // Corrupt file (#843 pattern): keep an inspectable copy before the
            // next append overwrites it, then start empty.
            await writeAtomic(corruptFile, rawText).catch(() => {});
            console.warn("[model-router] warning: routing history file is corrupt; quarantined and starting with an empty log.");
            return 0;
        }
        const entries = sanitizeEntries(parsed);
        // seed re-sanitizes + applies the rotation bound, so a file with more
        // entries than the cap keeps only the newest ones.
        return inner.seed(entries);
    }

    /** Resolves once every queued persist has settled (success or recorded failure). */
    function flush() {
        return pending;
    }

    function append({ event, router = "" }) {
        inner.append({ event, router });
        schedulePersist();
    }

    /**
     * Read-only snapshot: the in-memory snapshot plus the persistence state
     * (issue #898 criterion: GET /routers/metrics exposes it). `file` is the
     * basename only — the absolute path never leaves the machine-local store.
     */
    function snapshot() {
        const snap = inner.snapshot();
        return {
            ...snap,
            persistence: {
                persisted: true,
                entries: snap.history.length,
                cap: resolvedMax,
                file: basename(file),
            },
        };
    }

    return { append, record: inner.record, forget: inner.forget, snapshot, restore, flush };
}

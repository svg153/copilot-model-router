// Multi-step routers undo depth cache + stack readers (issue #200, extracted
// verbatim from routing-persistence.mjs; split again by issue #466).
//
// Owns the read side of the bounded snapshot stack under ROUTERS_BAK_DIR: the
// depth-cache module state (cachedUndoDepth / undoDepthScans, issue #196), the
// level reader `readLevels`, the capped re-scan loop (#215/#233) and its test
// seams. Everything that reads or writes the depth cache lives here so the
// per-process cache has exactly one backing store shared by the facade and
// reconcile.
//
// The write-side commands (snapshot / mirror / drop / restore, issue #166) moved
// to ./undo-commands.mjs; they are re-exported at the bottom so this module's
// public surface is unchanged for every importer. The mutual import between the
// two modules is a safe ESM cycle: neither runs cross-module code at load time.

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { fingerprintFiles, readRouterFiles } from "./router-files.mjs";
import { LEGACY_LEVEL_ID, LEVEL_META_FILE, LEVEL_PREFIX } from "./undo-commands.mjs";
import { ROUTERS_BAK_DIR } from "./paths.mjs";

/**
 * Issue #196: `routersUndoDepth` scans the whole snapshot stack (readdir +
 * per-level reads via `readLevels`) on every call, but it also runs on the
 * hot-path of every routing.json save — `notifyAfterPersist` echoes the depth
 * so tabs keep their "Deshacer disponible: N" chip in sync (issue #181). A
 * routing.json save never touches `routers.bak`, so that scan is pure waste
 * repeated per save. Cache the last computed depth and drop it only where the
 * stack actually changes (snapshot/push, level drop, undo, reconcile).
 *
 * Unlike `withRoutersLock` (cross-process since #823), the cache is per-process and
 * best-effort across
 * separate canvas instances writing the same directory; every mutation this
 * process performs through the module keeps it correct, and reconcile at
 * startup / mutation converges it after external changes.
 */
let cachedUndoDepth = /** @type {number | null} */ (null);
let undoDepthScans = 0;
// Issue #215: mutation epoch. Bumped by every point that clears the cache, i.e.
// whenever the on-disk stack may have changed. `routersUndoDepth` re-checks it
// after its async scan to refuse caching a value a concurrent mutation superseded.
let undoDepthEpoch = 0;
// Issue #233: bound the #215 re-scan loop. Under continuous invalidation the loop
// could otherwise run without limit; on overflow the depth read by the last
// complete scan is returned uncached (fail-open) and a warning is logged once.
// Exported so tests can assert the production bound.
export const UNDO_SCAN_MAX_ITERATIONS = 50;
// Backoff base for re-scans within one call: iteration n waits 5ms * n so the
// loop keeps the event loop responsive under sustained invalidation pressure.
const UNDO_SCAN_BACKOFF_BASE_MS = 5;
// Latency bound (issue #237, documented per issue #246): the backoff sleep is
// skipped on the final iteration, so a single routersUndoDepth call under
// continuous invalidation waits at most sum(5ms * n, n = 1..49) = 6125 ms
// (~6.1 s) before failing open with the last scanned depth. The issue #237
// estimate of ~6.4 s assumed a sleep after iteration 50 too; 6125 ms is the
// exact production bound with UNDO_SCAN_MAX_ITERATIONS = 50 and
// UNDO_SCAN_BACKOFF_BASE_MS = 5.
// Test seam (#233): shrinks the two bounds above so the overflow path is unit
// testable without dozens of seconds of backoff sleeps. Production never calls it.
let undoScanLoopLimits = { maxIterations: UNDO_SCAN_MAX_ITERATIONS, backoffBaseMs: UNDO_SCAN_BACKOFF_BASE_MS };
// Issue #233: the overflow signal is "log warn (una vez)": one warning per
// overflow event. A fresh stats reset (a test standing in for a fresh process)
// re-arms it.
let undoScanOverflowWarned = false;

/**
 * Test-only seam (#233): reports whether the last overflow logged a warning.
 *
 * @returns {boolean}
 */
export function undoScanOverflowLogged() {
    return undoScanOverflowWarned;
}

/**
 * Test-only seam (#233): override the scan-loop bounds (null restores the
 * production defaults) and re-arm the one-shot overflow warning.
 *
 * @param {{ maxIterations?: number | null; backoffBaseMs?: number | null }} [limits]
 * @returns {void}
 */
export function setUndoScanLoopLimitsForTests({ maxIterations = null, backoffBaseMs = null } = {}) {
    undoScanLoopLimits = {
        maxIterations: maxIterations ?? UNDO_SCAN_MAX_ITERATIONS,
        backoffBaseMs: backoffBaseMs ?? UNDO_SCAN_BACKOFF_BASE_MS,
    };
    undoScanOverflowWarned = false;
}

/**
 * Force the next `routersUndoDepth` to re-read the stack from disk.
 *
 * @returns {void}
 */
export function invalidateUndoDepthCache() {
    cachedUndoDepth = null;
    undoDepthEpoch += 1;
}

/**
 * @param {string} dir
 * @returns {Promise<Record<string, any>>} the parsed .meta, or {} when absent/malformed.
 */
async function readLevelMeta(dir) {
    try {
        const meta = JSON.parse(await readFile(join(dir, LEVEL_META_FILE), "utf8"));
        return meta && typeof meta === "object" ? meta : {};
    } catch {
        return {};
    }
}

/**
 * Stack levels, oldest first. The flat pre-#166 backup, when present, is the
 * oldest level; its timestamp comes from the directory mtime because the old
 * format stored none.
 *
 * Issue #196: every read that scans the whole snapshot stack goes through here,
 * and it is the expensive part (readdir + per-level reads). Counting those scans
 * is a test-only seam (see `routersUndoDepth`); production leaves it at 0 unless
 * a test resets/reads it.
 *
 * @returns {Promise<import("../routing/types.mjs").UndoLevel[]>}
 */
async function readLevels() {
    undoDepthScans += 1;
    const out = [];
    const flat = await readRouterFiles(ROUTERS_BAK_DIR);
    if (Object.keys(flat).length) {
        let timestamp = "";
        try {
            timestamp = (await stat(ROUTERS_BAK_DIR)).mtime.toISOString();
        } catch {
            /* unreadable mtime: the level is still usable */
        }
        out.push({
            id: LEGACY_LEVEL_ID,
            dir: ROUTERS_BAK_DIR,
            legacy: true,
            kind: "snapshot",
            timestamp,
            revision: fingerprintFiles(flat),
        });
    }
    let entries = [];
    try {
        entries = await readdir(ROUTERS_BAK_DIR, { withFileTypes: true });
    } catch {
        entries = [];
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const match = new RegExp(`^${LEVEL_PREFIX}(\\d+)$`).exec(entry.name);
        if (!match) continue;
        const dir = join(ROUTERS_BAK_DIR, entry.name);
        const files = await readRouterFiles(dir);
        const meta = await readLevelMeta(dir);
        out.push({
            id: Number(match[1]),
            dir,
            legacy: false,
            kind: typeof meta.kind === "string" ? meta.kind : "snapshot",
            timestamp: typeof meta.timestamp === "string" ? meta.timestamp : "",
            revision: fingerprintFiles(files),
        });
    }
    return out.sort((a, b) => a.id - b.id);
}

/**
 * Issue #233: helper for the regression test. Starts `work` (which must schedule
 * its first asynchronous step synchronously, as `readLevels` does), calls
 * `onInvalidate` repeatedly until `work` settles, and yields one event-loop turn
 * (setImmediate) between calls so the pending fs callbacks `work` awaits can
 * actually progress while invalidations keep landing. Every `onInvalidate` run is
 * therefore guaranteed to interleave with `work`'s in-flight scans — the
 * deterministic "continuous invalidation" the capped loop must survive. The loop
 * stops before running another callback once `work` has settled, so no stray
 * invalidation leaks into later tests.
 */
async function runUntilSettledInvalidating(work, onInvalidate) {
    const result = work();
    let settled = false;
    result.then(
        () => {
            settled = true;
        },
        () => {
            settled = true;
        }
    );
    while (!settled) {
        onInvalidate();
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    }
    return result;
}

const delay = (ms) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

/**
 * How many undos are pending: the depth of the snapshot stack.
 *
 * @returns {Promise<number>}
 */
export async function routersUndoDepth() {
    // Issue #215: the scan is awaited, so a mutation can land while it is in
    // flight and call `invalidateUndoDepthCache`. Pin the epoch before scanning
    // and only commit the value when no mutation bumped it meanwhile; otherwise
    // the value read is possibly stale and must be re-scanned.
    //
    // The invariant that makes the re-scan settle is NOT "the epoch cannot change
    // after `readLevels` returns" (the old wording was wrong): another mutation
    // can always land while the next scan is in flight. What holds is that this
    // function runs synchronously from the moment `readLevels`'s promise resolves
    // until the epoch comparison below, so nothing can interleave between the
    // resolution of that `await` and the comparison itself. The loop can only
    // converge once invalidations stop racing the scan.
    //
    // Issue #233: sustained invalidation could keep that race alive without any
    // bound, so the loop is capped at `UNDO_SCAN_MAX_ITERATIONS` scans with an
    // incrementing backoff between them. On overflow the depth read by the last
    // completed scan is returned without caching it (fail-open: a possibly stale
    // value beats no value, the caller still gets a defined number) and a warning
    // is logged once per overflow event so the situation is visible.
    //
    // Latency bound (issue #260): the sleeps below sum to at most
    // 5ms * (1 + 2 + ... + 49) = 6125 ms (~6.1 s) per call in the worst case
    // (see UNDO_SCAN_BACKOFF_BASE_MS above; exact derivation in #237/#246).
    if (cachedUndoDepth === null) {
        const { maxIterations, backoffBaseMs } = undoScanLoopLimits;
        let lastDepth = /** @type {number | null} */ (null);
        for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
            const epochBeforeScan = undoDepthEpoch;
            const depth = (await readLevels()).length;
            lastDepth = depth;
            if (epochBeforeScan === undoDepthEpoch) {
                cachedUndoDepth = depth;
                return depth;
            }
            cachedUndoDepth = null;
            if (iteration < maxIterations && backoffBaseMs > 0) {
                await delay(backoffBaseMs * iteration);
            }
        }
        if (!undoScanOverflowWarned) {
            undoScanOverflowWarned = true;
            console.warn(
                `undo depth cache: re-scan loop hit its ${maxIterations}-iteration cap under continuous invalidation; ` +
                    "returning the last scanned depth without caching it. Check for a mutation loop invalidating the cache."
            );
        }
        // Fail-open with the value read by the last complete iteration; uncached
        // so the next call gets a fresh chance to converge.
        return lastDepth;
    }
    return cachedUndoDepth;
}

/**
 * Test-only seam (#196): reports how many full stack scans `readLevels` has done
 * since the last reset and clears both the counter and the cached depth, so a
 * test can measure that repeated routing saves scan `routers.bak` only once.
 * Production code never calls it.
 *
 * @returns {{ scans: number; cached: number | null }}
 */
export function undoDepthScanStats() {
    return { scans: undoDepthScans, cached: cachedUndoDepth };
}

/**
 * Test-only seam (#196): zero the scan counter and invalidate the depth cache.
 *
 * @returns {void}
 */
export function resetUndoDepthStats() {
    undoDepthScans = 0;
    cachedUndoDepth = null;
    // #215: a reset clears the cache like a mutation would, so it must advance the
    // epoch too; otherwise an in-flight scan could still commit across the reset.
    undoDepthEpoch += 1;
    // #233: a reset stands in for a fresh process, so the one-shot overflow
    // warning is re-armed with it.
    undoScanOverflowWarned = false;
}

/**
 * Pending undos, newest first, with the metadata every level carries: when it was
 * taken, which mutation it snapshots and the routers revision it restores.
 *
 * @returns {Promise<import("../routing/types.mjs").UndoLevelView[]>}
 */
export async function routersUndoStack() {
    return (await readLevels())
        .map(({ id, legacy, kind, timestamp, revision }) => ({ id, legacy, kind, timestamp, revision }))
        .reverse();
}

// Issue #466: the snapshot / mirror / drop / restore primitives now live in
// ./undo-commands.mjs; re-exported so every importer keeps the exact same public
// surface (and the same function identities) as before the split.
export { dropLevel, restoreLevel, snapshotRouters, writeRootMarkerMirror } from "./undo-commands.mjs";

/** Exposed so the facade's undoRouters can walk the stack oldest-first. */
export { readLevels };

// #233: exposed for the regression test, which uses it to reproduce deterministic
// continuous invalidation of the bounded re-scan loop.
export { runUntilSettledInvalidating };

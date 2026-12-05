// Multi-step routers undo snapshot stack (issue #200, extracted verbatim from
// routing-persistence.mjs).
//
// Owns the whole bounded snapshot stack under ROUTERS_BAK_DIR: the depth cache
// module state (cachedUndoDepth / undoDepthScans, issue #196), the level helpers,
// and the snapshot / restore / drop primitives the mutations and recovery use.
// Everything that reads or writes the depth cache lives here so the per-process
// cache has exactly one backing store shared by the facade and reconcile.

import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { isSafeRouterName } from "../routing-core.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { ROUTERS_BAK_DIR, ROUTERS_DIR, RENAME_MARKER } from "./paths.mjs";
import { fingerprintFiles, readRouterFiles } from "./router-files.mjs";

/**
 * Issue #196: `routersUndoDepth` scans the whole snapshot stack (readdir +
 * per-level reads via `readLevels`) on every call, but it also runs on the
 * hot-path of every routing.json save — `notifyAfterPersist` echoes the depth
 * so tabs keep their "Deshacer disponible: N" chip in sync (issue #181). A
 * routing.json save never touches `routers.bak`, so that scan is pure waste
 * repeated per save. Cache the last computed depth and drop it only where the
 * stack actually changes (snapshot/push, level drop, undo, reconcile).
 *
 * Like `withRoutersLock` (#182), the cache is per-process and best-effort across
 * separate canvas instances writing the same directory; every mutation this
 * process performs through the module keeps it correct, and reconcile at
 * startup / mutation converges it after external changes.
 */
let cachedUndoDepth = null;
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

/** Test-only seam (#233): reports whether the last overflow logged a warning. */
export function undoScanOverflowLogged() {
    return undoScanOverflowWarned;
}

/**
 * Test-only seam (#233): override the scan-loop bounds (null restores the
 * production defaults) and re-arm the one-shot overflow warning.
 */
export function setUndoScanLoopLimitsForTests({ maxIterations = null, backoffBaseMs = null } = {}) {
    undoScanLoopLimits = {
        maxIterations: maxIterations ?? UNDO_SCAN_MAX_ITERATIONS,
        backoffBaseMs: backoffBaseMs ?? UNDO_SCAN_BACKOFF_BASE_MS,
    };
    undoScanOverflowWarned = false;
}

/** Force the next `routersUndoDepth` to re-read the stack from disk. */
export function invalidateUndoDepthCache() {
    cachedUndoDepth = null;
    undoDepthEpoch += 1;
}

// ------------------------- undo snapshot stack (issue #166) ------------------
//
// The routers backup used to hold exactly one snapshot (single-step undo). It now
// holds a bounded stack: one directory per level under ROUTERS_BAK_DIR, each
// carrying the whole routers directory as it was before one mutation plus a small
// .meta file (timestamp and mutation kind). /routers/undo pops the newest level,
// so repeated undos walk the mutation history backwards.
//
// The stack is derived by listing the directory: no index file to keep in sync, so
// a half-written level costs at most one undo step and never hides the rest.
// Layout (invisible to readRouterFiles, which only sees *.json):
//   routers.bak/undo-1/*.json         the routers directory as it was before that mutation
//   routers.bak/undo-1/.meta          {"kind":"save","timestamp":"..."}
//   routers.bak/undo-1/.last-rename   the rename marker of that mutation, if it was one
//
// A backup written by an older version (flat *.json directly in ROUTERS_BAK_DIR,
// plus a root .last-rename) is read as the oldest level, in place, and consumed
// like any other. Its first undo keeps the exact single-step semantics it always
// had.
//
// The root .last-rename is kept as a mirror of the newest level's marker: the
// marker belongs to the snapshot the next undo will restore, so the mirror makes
// the pending rename discoverable without walking the levels.
const LEVEL_PREFIX = "undo-";
const LEVEL_META_FILE = ".meta";
const UNDO_STACK_LIMIT = 10;
const LEGACY_LEVEL_ID = 0;

function levelDirFor(id) {
    return id === LEGACY_LEVEL_ID ? ROUTERS_BAK_DIR : join(ROUTERS_BAK_DIR, `${LEVEL_PREFIX}${id}`);
}

async function readLevelMeta(dir) {
    try {
        const meta = JSON.parse(await readFile(join(dir, LEVEL_META_FILE), "utf8"));
        return meta && typeof meta === "object" ? meta : {};
    } catch {
        return {};
    }
}

async function readLevelMarker(dir) {
    try {
        const marker = JSON.parse(await readFile(join(dir, RENAME_MARKER), "utf8"));
        return marker && typeof marker === "object" ? marker : null;
    } catch {
        return null;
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

/** How many undos are pending: the depth of the snapshot stack. */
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
        let lastDepth = null;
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
 */
export function undoDepthScanStats() {
    return { scans: undoDepthScans, cached: cachedUndoDepth };
}

/** Test-only seam (#196): zero the scan counter and invalidate the depth cache. */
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
 */
export async function routersUndoStack() {
    return (await readLevels())
        .map(({ id, legacy, kind, timestamp, revision }) => ({ id, legacy, kind, timestamp, revision }))
        .reverse();
}

function sameFileSet(a, b) {
    const names = Object.keys(a);
    return names.length === Object.keys(b).length && names.every((name) => b[name] === a[name]);
}

/**
 * Snapshots the current routers directory as a new stack level before a mutation,
 * mirroring backupRouting's lesson: a snapshot identical to the newest level is
 * skipped so a no-op write cannot push a useless level on top of a good one. An
 * empty pre-mutation state is still recorded once the stack has levels, because
 * that is what makes the creation (and the deletion of the last router) undoable.
 * Returns the directory the next undo will restore: the new level, or the existing
 * top level when the push was skipped. A rename marker belongs to the mutation
 * that wrote it, so every snapshot clears the root mirror first: a stale marker
 * must never delete a file this snapshot did not create (issue #146).
 */
export async function snapshotRouters(kind = "save") {
    await unlink(join(ROUTERS_BAK_DIR, RENAME_MARKER)).catch(() => {});
    const current = await readRouterFiles(ROUTERS_DIR);
    const levels = await readLevels();
    const newest = levels[levels.length - 1];
    if (newest) {
        if (sameFileSet(current, await readRouterFiles(newest.dir))) return newest.dir;
    } else if (!Object.keys(current).length) {
        return null;
    }

    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    const dir = levelDirFor((newest?.id ?? LEGACY_LEVEL_ID) + 1);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const [file, content] of Object.entries(current)) {
        await writeFile(join(dir, file), content, "utf8");
    }
    await writeFile(
        join(dir, LEVEL_META_FILE),
        `${JSON.stringify({ kind, timestamp: new Date().toISOString(), revision: fingerprintFiles(current) }, null, 2)}\n`,
        "utf8"
    );
    // Bounded stack: the oldest level falls off first, a pending legacy snapshot
    // included, so the depth never exceeds UNDO_STACK_LIMIT.
    let depth = levels.length + 1;
    for (let cursor = 0; depth > UNDO_STACK_LIMIT; cursor += 1) {
        await dropLevel(levels[cursor]);
        depth -= 1;
    }
    invalidateUndoDepthCache();
    return dir;
}

/** Mirror at the backup root: the marker of the level the next undo will restore. */
export async function writeRootMarkerMirror(levels) {
    const newest = levels[levels.length - 1];
    await unlink(join(ROUTERS_BAK_DIR, RENAME_MARKER)).catch(() => {});
    if (!newest) return;
    const marker = await readLevelMarker(newest.dir);
    if (marker) {
        await mkdir(ROUTERS_BAK_DIR, { recursive: true });
        await writeFile(join(ROUTERS_BAK_DIR, RENAME_MARKER), JSON.stringify(marker), "utf8");
    }
}

export async function dropLevel(level) {
    if (level.legacy) {
        for (const file of Object.keys(await readRouterFiles(ROUTERS_BAK_DIR))) {
            await unlink(join(ROUTERS_BAK_DIR, file)).catch(() => {});
        }
        await unlink(join(ROUTERS_BAK_DIR, RENAME_MARKER)).catch(() => {});
        invalidateUndoDepthCache();
        return;
    }
    await rm(level.dir, { recursive: true, force: true });
    invalidateUndoDepthCache();
}

/**
 * Restores a pre-#166 flat snapshot exactly the way single-step undo did: a
 * per-file swap against the backup, plus removal of the file a rename created.
 * The caller consumes the level afterwards, so a second undo walks the stack
 * instead of replaying the swap forward.
 */
async function restoreLegacyLevel(level) {
    const backup = await readRouterFiles(level.dir);
    let changed = false;
    for (const file of Object.keys(backup)) {
        const prevRaw = backup[file];
        const target = join(ROUTERS_DIR, file);
        let curRaw = null;
        try {
            curRaw = await readFile(target, "utf8");
        } catch {
            /* deleted since the backup: undo restores it */
        }
        if (curRaw === prevRaw) continue;
        changed = true;
        await mkdir(ROUTERS_DIR, { recursive: true });
        await writeAtomic(target, prevRaw);
    }
    const marker = await readLevelMarker(level.dir);
    if (marker && typeof marker.to === "string" && isSafeRouterName(marker.to)) {
        try {
            await unlink(join(ROUTERS_DIR, `${marker.to}.json`));
            changed = true;
        } catch {
            /* the renamed file is already gone: nothing to remove */
        }
    }
    return changed;
}

/**
 * Restores one stack level: the routers directory becomes a copy of the snapshot,
 * so files the mutation created disappear and files it changed come back. Returns
 * false when the directory already matched the level.
 */
export async function restoreLevel(level) {
    if (level.legacy) return restoreLegacyLevel(level);
    const files = await readRouterFiles(level.dir);
    const current = await readRouterFiles(ROUTERS_DIR);
    const marker = await readLevelMarker(level.dir);
    let changed = false;
    for (const [file, content] of Object.entries(files)) {
        if (current[file] === content) continue;
        await mkdir(ROUTERS_DIR, { recursive: true });
        await writeAtomic(join(ROUTERS_DIR, file), content);
        changed = true;
    }
    for (const file of Object.keys(current)) {
        if (file in files) continue;
        await unlink(join(ROUTERS_DIR, file)).catch(() => {});
        changed = true;
    }
    if (marker && typeof marker.to === "string" && isSafeRouterName(marker.to)) {
        try {
            await unlink(join(ROUTERS_DIR, `${marker.to}.json`));
            changed = true;
        } catch {
            /* the renamed file is already gone: nothing to remove */
        }
    }
    return changed;
}

/** Exposed so the facade's undoRouters can walk the stack oldest-first. */
export { readLevels };

// #233: exposed for the regression test, which uses it to reproduce deterministic
// continuous invalidation of the bounded re-scan loop.
export { runUntilSettledInvalidating };

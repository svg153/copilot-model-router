// Routing persistence (issue #84): all disk operations — load, save, reset,
// undo, revisions, router-file read/write — on top of the pure functions in
// routing-core.mjs. routing.mjs re-exports everything so existing consumers
// keep importing from one module.

import { copyFile, mkdir, open, readdir, readFile, stat, writeFile, rename, rm, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import {
    ClientError,
    COPILOT_HOME,
    DEFAULT_ROUTING,
    isSafeRouterName,
    detectedCatalog,
    defaultRoutingFor,
    mergeRouting,
    modelsFromCatalog,
    normalizeRouterDoc,
    normalizeRoutingModels,
    parseRouting,
} from "./routing-core.mjs";

export const ARTIFACT_DIR = join(COPILOT_HOME, "extensions", "model-router", "artifacts");
export const ROUTING_FILE = join(ARTIFACT_DIR, "routing.json");
export const ROUTING_BAK_FILE = `${ROUTING_FILE}.bak`;

// ============================== Routers directory (issue #68) ================
//
// On-disk persistence for router definitions: per-file .json under a named
// directory, multi-step undo via a bounded snapshot stack (issue #166),
// optimistic 412 on stale baseRevision.

export const ROUTERS_DIR = join(COPILOT_HOME, "extensions", "model-router", "routers");
export const ROUTERS_BAK_DIR = `${ROUTERS_DIR}.bak`;

/**
 * Sidecar that marks the last mutation as a rename (issue #146). Deliberately
 * without the .json extension so readRouterFiles ignores it; undoRouters uses it
 * to remove the file a rename created, which the backup swap alone cannot delete
 * (the new name has no counterpart in the snapshot).
 */
const RENAME_MARKER = ".last-rename";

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

/** Force the next `routersUndoDepth` to re-read the stack from disk. */
function invalidateUndoDepthCache() {
    cachedUndoDepth = null;
}

/**
 * Writes data to `target` atomically via a uniquely named tmp file + rename.
 *
 * Issue #127: the old fixed "target + .tmp" suffix was shared by two concurrent
 * writers of the same file (the same router open in two windows). One writer's
 * `rename` can move
 * the tmp out from under the other's still-in-progress `writeFile`, or clobber the
 * half-written bytes — an integrity race against the user's own session. A unique
 * tmp name per write (pid + timestamp + counter) makes every write independent:
 * neither writer can rename the other's tmp away, and the live file is only ever
 * replaced by a complete rename.
 *
 * Issue #164: with COPILOT_ROUTER_FSYNC=1 the tmp is additionally flushed to disk
 * (filehandle sync, FlushFileBuffers on Windows) before the rename, so a power
 * loss cannot leave a target whose bytes never reached the platter. The flag is
 * read per write; without it the write keeps the fast writeFile+rename path with
 * no extra disk round-trip.
 */
let tmpSeq = 0;

function fsyncRequested() {
    return process.env.COPILOT_ROUTER_FSYNC === "1";
}

async function writeAtomic(target, data) {
    tmpSeq = (tmpSeq + 1) % 1_000_000;
    const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.${tmpSeq.toString(36)}.tmp`;
    let landed = false;
    try {
        if (fsyncRequested()) {
            const handle = await open(tmp, "w");
            try {
                await handle.writeFile(data, "utf8");
                await handle.sync();
            } finally {
                await handle.close();
            }
        } else {
            await writeFile(tmp, data, "utf8");
        }
        await fsRename(tmp, target);
        landed = true;
    } finally {
        // Only a transient lock (Windows EPERM/EBUSY) reaches here: drop our own
        // unique tmp so a failed write never strands a stale file next to the target.
        if (!landed) await unlink(tmp).catch(() => {});
    }
}

/** Reads every *.json in a directory into { filename: content }, skipping unreadable files. */
export async function readRouterFiles(dir) {
    const out = {};
    let entries;
    try {
        entries = await readdir(dir);
    } catch {
        return out;
    }
    for (const file of entries.filter((entry) => entry.endsWith(".json")).sort()) {
        try {
            out[file] = await readFile(join(dir, file), "utf8");
        } catch {
            /* unreadable file: skipped, the tab keeps working with the rest */
        }
    }
    return out;
}

/**
 * Valid router definitions, sorted by filename. Structurally invalid files are
 * skipped rather than breaking the whole tab; model ids are kept as written
 * (strictModels off) so catalog drift cannot hide a router the user saved.
 */
export async function loadRouters() {
    const catalog = await detectedCatalog();
    const models = modelsFromCatalog(catalog);
    const out = [];
    for (const raw of Object.values(await readRouterFiles(ROUTERS_DIR))) {
        try {
            out.push(normalizeRouterDoc(parseRouting(raw), models, { strictModels: false }));
        } catch {
            /* broken router file: skipped */
        }
    }
    return out;
}

/** Content fingerprint of a set of router files (sorted filename + content). */
function fingerprintFiles(files) {
    const names = Object.keys(files);
    if (!names.length) return "absent";
    const hash = createHash("sha256");
    for (const name of names) {
        hash.update(name);
        hash.update(files[name]);
    }
    return hash.digest("hex").slice(0, 16);
}

/**
 * Content fingerprint of the whole routers directory (sorted filename +
 * content), so one revision covers every router the way routingRevision
 * covers routing.json. "absent" is the normal first-run state.
 */
export async function routersRevision() {
    return fingerprintFiles(await readRouterFiles(ROUTERS_DIR));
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

/** How many undos are pending: the depth of the snapshot stack. */
export async function routersUndoDepth() {
    if (cachedUndoDepth === null) {
        cachedUndoDepth = (await readLevels()).length;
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
async function snapshotRouters(kind = "save") {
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
async function writeRootMarkerMirror(levels) {
    const newest = levels[levels.length - 1];
    await unlink(join(ROUTERS_BAK_DIR, RENAME_MARKER)).catch(() => {});
    if (!newest) return;
    const marker = await readLevelMarker(newest.dir);
    if (marker) {
        await mkdir(ROUTERS_BAK_DIR, { recursive: true });
        await writeFile(join(ROUTERS_BAK_DIR, RENAME_MARKER), JSON.stringify(marker), "utf8");
    }
}

async function dropLevel(level) {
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
async function restoreLevel(level) {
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

function routerConflictError(current, routers) {
    // Issue #182: honest wording. The revision check reads the on-disk fingerprint,
    // so another process's *completed* write is normally detected; what is NOT
    // guaranteed is detection of two writers interleaving inside the check-then-write
    // window across separate processes (see the serialisation note below).
    const error = new ClientError("Otra escritura guardó cambios en los routers antes que tú (entre procesos distintos la detección es solo de mejor esfuerzo).");
    error.status = 412;
    error.routers = routers;
    error.revision = current;
    return error;
}

// ---------------- mutation serialisation + rename transaction (issue #167) -----
//
// The optimistic 412 on baseRevision used to be a read-then-write separated by
// awaits: two concurrent /routers/save calls carrying the same revision both
// passed the check and the second silently overwrote the first (the TOCTOU
// window the r5 security review flagged). Every routers-directory mutation now
// runs through one promise-chain mutex, so the revision check and the write that
// follows it are one indivisible step against other in-process mutations: among
// concurrent writers sharing a baseRevision exactly one wins and the rest get 412.
//
// LIMITATION (issue #182, documented instead of locked): `withRoutersLock` is a
// JavaScript promise chain, so it serialises mutations of THIS process only. Each
// open canvas instance boots its own loopback server (extension.mjs keeps one
// `servers` entry per instanceId), and every instance points at the same
// ROUTERS_DIR. Two separate processes carrying the same baseRevision can both
// pass the revision check inside the read-then-write window between
// `routersRevision()` and the write, and the second silently overwrites the
// first: the 412 is best-effort across processes. The same applies to
// `reconcileRoutersUnlocked()`, which settles rename journals found on disk even
// when another process wrote them mid-operation. A cross-process lock file was
// deliberately NOT added: no reproducible two-process clobber test exists that a
// lock would make deterministic, and a stale-lock failure mode would be worse
// than the narrow race it closes.
//
// A rename used to be "write the new file, then unlink the old one": between the
// two a window existed where both routers were visible, and a crash inside it
// left the duplicate on disk. The rename is now a swap journalled by a marker:
// the intent ({from, to, staged content, previous content}) lands first as a
// hidden ".rename-*" sidecar — deliberately not .json, so readRouterFiles (and
// therefore every revision fingerprint) never sees it. The new content is
// written onto the OLD path, then a single atomic filesystem move swaps the
// name: the two files never coexist because the new name appears at the exact
// instant the old one disappears. A crash at any point leaves the marker behind,
// and reconcileRouters() — run at the head of every mutation, under the lock,
// and again at every server startup (issue #178) — completes or abandons the
// swap deterministically from the marker's own data.

let routersLockTail = Promise.resolve();

// Test-only fault-injection seam (issue #180). Production code never arms it:
// `fsFail` stays null, every wrapped call falls through to the original fs
// binding, and the wrappers below are byte-for-byte the same operations. The
// crash-recovery suite arms one-shot failures at each point of the journaled
// rename path (journal write, staging write, commit rename) to prove no point
// of the sequence can leave visible inconsistent state.
//
// Hardening (issue #198): the seam is gated behind an explicit env flag
// `COPILOT_ROUTER_FS_INJECTION === "1"`. Without it, `injectFsFailure` and
// `clearInjectedFsFailure` are no-ops, so a direct importer of this module
// (the seams are NOT on the public routing.mjs facade) cannot arm a failure in
// a real user runtime. They stay exported for test compatibility; the
// crash-recovery suite opts in via that env in its setup.
let fsFail = null;

function fsInjectionEnabled() {
    return process.env.COPILOT_ROUTER_FS_INJECTION === "1";
}

/** Arm a one-shot failure of `fsName` for the next call whose first string
 *  argument matches `pathIncludes` (a substring, or a predicate on the path).
 *  The arm is consumed by the FIRST call that matches; it never leaks: the
 *  wrappers clear it once fired, and `fsFail` is module-private.
 *  TEST SEAM ONLY: a no-op unless COPILOT_ROUTER_FS_INJECTION === "1" (#198). */
export function injectFsFailure(fsName, pathIncludes) {
    if (!fsInjectionEnabled()) return;
    fsFail = { fsName, pathIncludes, fired: false };
}

/** Disarm a pending injection that never matched, so it cannot leak into a later call.
 *  TEST SEAM ONLY: a no-op unless COPILOT_ROUTER_FS_INJECTION === "1" (#198). */
export function clearInjectedFsFailure() {
    if (!fsInjectionEnabled()) return;
    fsFail = null;
}

function maybeFail(fsName, args) {
    if (fsFail && !fsFail.fired && fsFail.fsName === fsName) {
        const target = String(args[0] ?? "");
        const hit = typeof fsFail.pathIncludes === "function"
            ? fsFail.pathIncludes(target)
            : target.includes(fsFail.pathIncludes);
        if (hit) {
            fsFail.fired = true;
            return Promise.reject(Object.assign(new Error(`inyección de fallo #180 en ${fsName}`), { code: "EIO" }));
        }
    }
    return undefined;
}

const fsWriteFile = (...args) => maybeFail("writeFile", args) ?? writeFile(...args);
const fsRename = (...args) => maybeFail("rename", args) ?? rename(...args);
const fsUnlink = (...args) => maybeFail("unlink", args) ?? unlink(...args);

/** Serialises routers mutations: `task` starts once every earlier one settled. */
function withRoutersLock(task) {
    const run = routersLockTail.then(() => task());
    // A failed mutation must never wedge the chain: swallow before chaining,
    // while the caller still sees the rejection through `run`.
    routersLockTail = run.catch(() => {});
    return run;
}

const RENAME_JOURNAL_PREFIX = ".rename-";
let renameJournalSeq = 0;

/**
 * GC of orphaned writeAtomic temporaries (issue #179).
 *
 * `writeAtomic` writes to a uniquely named `${target}.${pid}.${ts}.${seq}.tmp`
 * and renames it onto the target. If the process is killed between the write and
 * the rename, the tmp is stranded in ROUTERS_DIR forever — nothing else collects
 * it (`readRouterFiles` ignores non-`.json`, and `listRenameJournals` only settles
 * `.rename-*` markers). These files never affect the revision fingerprint or load,
 * so this is pure hygiene: reclaim them during reconcile/startup.
 *
 * Safety rules (a tmp is only removed when we are sure no writer owns it):
 * - only files matching the writeAtomic naming scheme are considered; anything
 *   else ending in `.tmp` is left untouched;
 * - files carrying OUR pid are never removed — they belong to a writeAtomic still
 *   in flight in this process;
 * - files from another pid are removed once their age reaches the threshold
 *   (strictly younger files are kept), so a concurrent write in a live process
 *   (which stamps a fresh timestamp) is safe. A dead process stops refreshing
 *   its timestamps, so its orphans age out.
 *
 * The threshold defaults to 2 minutes (writeAtomic completes in milliseconds) and
 * is overridable via COPILOT_ROUTER_TMP_GC_MS for tests. Issue #193: any override
 * is clamped to a small floor (TMP_GC_MIN_AGE_MS) so a test threshold of 0 cannot
 * reclaim a foreign tmp being written in the same instant — the race flagged in
 * the PR #190 review. Reclaiming an in-flight tmp requires the writer to have
 * stopped refreshing it, which the floor guarantees is observed.
 */
const TMP_SUFFIX = ".tmp";
const DEFAULT_TMP_MAX_AGE_MS = 120_000;
// Issue #193: minimum age a foreign tmp must reach before the GC may reclaim it,
// even when COPILOT_ROUTER_TMP_GC_MS is configured lower. Protects a tmp another
// live process is writing right now (its fresh ts lands inside this window).
const TMP_GC_MIN_AGE_MS = 1_000;

function tmpMaxAgeMs() {
    const raw = Number(process.env.COPILOT_ROUTER_TMP_GC_MS);
    const configured = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TMP_MAX_AGE_MS;
    return Math.max(configured, TMP_GC_MIN_AGE_MS);
}

/** Parses `${base}.${pid}.${tsBase36}.${seqBase36}.tmp` into { pid, ts } or null. */
function parseTmpName(name) {
    if (!name.endsWith(TMP_SUFFIX)) return null;
    const parts = name.slice(0, -TMP_SUFFIX.length).split(".");
    if (parts.length < 4) return null;
    const pidPart = parts[parts.length - 3];
    const tsPart = parts[parts.length - 2];
    const seqPart = parts[parts.length - 1];
    if (!/^\d+$/.test(pidPart) || !/^[0-9a-z]+$/.test(tsPart) || !/^[0-9a-z]+$/.test(seqPart)) {
        return null;
    }
    const pid = Number(pidPart);
    const ts = parseInt(tsPart, 36);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(ts) || ts <= 0) return null;
    return { pid, ts };
}

/**
 * Removes orphaned writeAtomic temporaries from `dir`. Returns the count of
 * files this pass actually reclaimed. Never throws: an unlink that fails (a
 * concurrent writer re-claimed the name, a transient lock) is skipped and left
 * uncounted. Call only while holding the routers lock. Defaults to ROUTERS_DIR;
 * the reconcile also runs it over dirname(ROUTING_FILE) to catch routing.json
 * temporaries stranded in ARTIFACT_DIR (#192).
 */
export async function gcOrphanedTmpFiles(dir = ROUTERS_DIR) {
    let entries;
    try {
        entries = await readdir(dir);
    } catch {
        return { removed: 0 };
    }
    const now = Date.now();
    const maxAge = tmpMaxAgeMs();
    let removed = 0;
    for (const name of entries) {
        const meta = parseTmpName(name);
        if (!meta) continue;
        if (meta.pid === process.pid) continue;
        if (now - meta.ts < maxAge) continue;
        // Issue #192: only count a file this pass actually reclaimed. A failed
        // unlink (a concurrent writer re-claimed the name, a transient Windows
        // lock, or a stray non-file matching the scheme) leaves the entry on
        // disk, so incrementing the counter there would overstate the result.
        try {
            await unlink(join(dir, name));
            removed += 1;
        } catch {
            /* unlink failed: the file is still there, don't count it */
        }
    }
    return { removed };
}

async function listRenameJournals() {
    let entries;
    try {
        entries = await readdir(ROUTERS_DIR);
    } catch {
        return [];
    }
    return entries.filter((entry) => entry.startsWith(RENAME_JOURNAL_PREFIX)).sort();
}

/**
 * Settles one rename marker. The staged-new-content case completes the move
 * (that is the committed intent of a write-ahead marker) — but only when the
 * target is absent or already holds the staged bytes: a marker whose target
 * was rewritten with newer content in the meantime is abandoned, never renamed
 * over (#180). A create-only intent
 * whose target never appeared is replayed; every other case (the old file still
 * holds the pre-rename bytes, a later external write owns the directory, the
 * move already landed) abandons the marker and leaves the current bytes alone,
 * so recovery never clobbers a newer truth. Markers carrying unsafe names are
 * stale or tampered artifacts: dropped without touching any router file, the
 * same #162 guard the mutation paths apply.
 */
async function finaliseRenameJournal(entry) {
    const journalPath = join(ROUTERS_DIR, entry);
    let journal;
    try {
        journal = JSON.parse(await readFile(journalPath, "utf8"));
    } catch {
        // A marker too broken to parse carries no recoverable intent: drop it.
        await unlink(journalPath).catch(() => {});
        return;
    }
    const from = journal?.from;
    const to = journal?.to;
    const content = journal?.content;
    if (
        typeof from !== "string" ||
        typeof to !== "string" ||
        typeof content !== "string" ||
        !isSafeRouterName(from) ||
        !isSafeRouterName(to)
    ) {
        await unlink(journalPath).catch(() => {});
        return;
    }
    const fromFile = join(ROUTERS_DIR, `${from}.json`);
    const toFile = join(ROUTERS_DIR, `${to}.json`);
    let fromRaw = null;
    try {
        fromRaw = await readFile(fromFile, "utf8");
    } catch {
        /* the old name is already gone */
    }
    let toExists = false;
    try {
        toExists = (await stat(toFile)).isFile();
    } catch {
        /* the new name has not appeared yet */
    }
    if (fromRaw === content) {
        // Crashed between staging the content and moving it: complete the swap.
        // Issue #180 (newer-truth guard): rename() replaces an existing target,
        // so before replaying it the target must be absent or already carry the
        // staged bytes. A stale or tampered journal whose new name now holds a
        // DIFFERENT, newer truth must be abandoned instead of destroying it —
        // the same invariant the abandon branches above rely on.
        let toIsStagedTruth = !toExists;
        if (toExists) {
            try {
                toIsStagedTruth = (await readFile(toFile, "utf8")) === content;
            } catch {
                toIsStagedTruth = false;
            }
        }
        if (toIsStagedTruth) {
            try {
                await fsRename(fromFile, toFile);
            } catch {
                await writeAtomic(toFile, content).catch(() => {});
                await fsUnlink(fromFile).catch(() => {});
            }
        }
        // When the target holds newer bytes the swap is abandoned: the staged
        // old name keeps its bytes untouched and only the journal is retired.
    } else if (fromRaw === null && !toExists) {
        // The old name was already absent when the rename started: the intent
        // was a plain create under the new name; replay it.
        await writeAtomic(toFile, content).catch(() => {});
    }
    await unlink(journalPath).catch(() => {});
}

/** Resolves every interrupted rename. Call only while holding the routers lock. */
async function reconcileRoutersUnlocked() {
    for (const entry of await listRenameJournals()) {
        await finaliseRenameJournal(entry);
    }
    // Issue #179: reclaim stranded writeAtomic temporaries while we are here.
    // Issue #192: routing.json is written atomically into ARTIFACT_DIR by
    // saveRouting/resetRouting/undoRouting, so a crash between write and rename
    // strands `routing.json.<pid>.<ts>.<seq>.tmp` there too. Reclaim both dirs;
    // they never overlap (routers vs. artifacts), so no double-count.
    await gcOrphanedTmpFiles(ROUTERS_DIR);
    await gcOrphanedTmpFiles(dirname(ROUTING_FILE));
    // Issue #196: reconciliation converges the directory after a crash; drop the
    // cached depth so the next read re-scans even if settling a journal moved a
    // level. (A rename settles in ROUTERS_DIR, not the stack, but invalidating is
    // cheap here and keeps the cache honest after any external recovery.)
    invalidateUndoDepthCache();
}

/**
 * Public entry point of rename recovery: converges the routers directory after
 * a process died mid-rename. Every mutation reconciles internally under the
 * serialisation lock before touching anything, and server.mjs's startServer()
 * awaits this at every boot (issue #178) so a directory left inconsistent by a
 * crash is converged before the canvas can read it; a test simulating a restart
 * calls it the same way. It takes the same lock as the mutations, so calling it
 * concurrently with a mutation is safe.
 */
export async function reconcileRouters() {
    await withRoutersLock(reconcileRoutersUnlocked);
    return { routers: await loadRouters(), revision: await routersRevision() };
}

/**
 * Old-path-first rename under the marker, so both names are never visible at
 * once and a mid-operation death leaves a recoverable journal behind. On any
 * in-process failure the staged bytes are rolled back (the client saw an error,
 * so it must see the old state), and the marker is retired either way.
 */
async function commitJournaledRename({ from, to, json }) {
    await mkdir(ROUTERS_DIR, { recursive: true });
    const fromFile = join(ROUTERS_DIR, `${from}.json`);
    const toFile = join(ROUTERS_DIR, `${to}.json`);
    renameJournalSeq = (renameJournalSeq + 1) % 1_000_000;
    const journalPath = join(
        ROUTERS_DIR,
        `${RENAME_JOURNAL_PREFIX}${Date.now().toString(36)}${renameJournalSeq.toString(36)}`
    );
    let previous = null;
    try {
        previous = await readFile(fromFile, "utf8");
    } catch {
        /* the old name is already gone: the rename degrades into a create */
    }
    await fsWriteFile(journalPath, JSON.stringify({ from, to, content: json, previous }), "utf8");
    let landed = false;
    try {
        if (previous === null) {
            await writeAtomic(toFile, json);
        } else {
            // Stage the new content on the old path, then one atomic move swaps
            // the name. rename() (uv_rename) replaces an existing target with
            // POSIX semantics on Windows too.
            await writeAtomic(fromFile, json);
            await fsRename(fromFile, toFile);
        }
        landed = true;
    } finally {
        // No explicit rethrow: finally lets the original fs error propagate (a
        // 500-class failure per #108; the #124 contract reserves ClientError for
        // caller-fixable 400s), while cleanup below always runs.
        if (landed) {
            await unlink(journalPath).catch(() => {});
        } else {
            let staged = false;
            try {
                staged = (await readFile(fromFile, "utf8")) === json;
            } catch {
                /* the old file is gone: nothing to restore under the old name */
            }
            if (staged && typeof previous === "string") {
                await writeAtomic(fromFile, previous).catch(() => {});
            }
            await unlink(journalPath).catch(() => {});
        }
    }
}

export async function saveRouter(doc, { baseRevision, originalName } = {}) {
    const catalog = await detectedCatalog();
    const models = modelsFromCatalog(catalog);
    const router = normalizeRouterDoc(doc, models);
    // Issue #146: a rename carries the previous name so the old file can be
    // removed instead of orphaned. Validated with isSafeRouterName before any
    // join/unlink: an invalid, traversal-shaped or Windows-reserved name is a
    // 400, never a path (issue #162).
    const from = typeof originalName === "string" ? originalName.trim() : "";
    const isRename = Boolean(from) && from !== router.name;
    if (isRename && !isSafeRouterName(from)) throw new ClientError("Nombre de router inválido.");
    const json = `${JSON.stringify(router, null, 2)}\n`;
    // Issue #167: from here the whole mutation — reconcile, revision check,
    // snapshot, write — is one step serialised against every other routers
    // mutation, so the baseRevision check happens at the commit point and two
    // concurrent writers carrying the same revision cannot both land.
    return withRoutersLock(async () => {
        await reconcileRoutersUnlocked();
        // Issue #167: the check runs inside the serialisation lock, so it is a
        // commit-point check: no other routers mutation can land between reading
        // the current revision and writing this one.
        if (typeof baseRevision === "string" && baseRevision) {
            const current = await routersRevision();
            if (current !== baseRevision) throw routerConflictError(current, await loadRouters());
        }
        const snapshotDir = await snapshotRouters(isRename ? "rename" : "save");
        await mkdir(ROUTERS_DIR, { recursive: true });
        if (isRename) {
            await commitJournaledRename({ from, to: router.name, json });
            // Record the marker on the snapshot the next undo restores, plus its
            // root mirror, so undoRouters can restore the old name and delete the
            // new one in one step (issue #146). Only now that the swap landed: a
            // failed rename rolled back and must not leave an undo marker behind.
            // When the snapshot was skipped the marker still belongs to the top level.
            const payload = JSON.stringify({ from, to: router.name });
            await mkdir(ROUTERS_BAK_DIR, { recursive: true });
            if (snapshotDir) await writeFile(join(snapshotDir, RENAME_MARKER), payload, "utf8");
            await writeFile(join(ROUTERS_BAK_DIR, RENAME_MARKER), payload, "utf8");
        } else {
            await writeAtomic(join(ROUTERS_DIR, `${router.name}.json`), json);
        }
        return { router, revision: await routersRevision(), undos: await routersUndoDepth() };
    });
}

export async function deleteRouter(name, { baseRevision } = {}) {
    const slug = typeof name === "string" ? name.trim() : "";
    if (!isSafeRouterName(slug)) throw new ClientError("Nombre de router inválido.");
    // Issue #167: same commit-point serialisation as saveRouter.
    return withRoutersLock(async () => {
        await reconcileRoutersUnlocked();
        if (typeof baseRevision === "string" && baseRevision) {
            const current = await routersRevision();
            if (current !== baseRevision) throw routerConflictError(current, await loadRouters());
        }
        await snapshotRouters("delete");
        try {
            await unlink(join(ROUTERS_DIR, `${slug}.json`));
        } catch {
            throw new ClientError(`No existe el router «${slug}».`);
        }
        return { revision: await routersRevision(), undos: await routersUndoDepth() };
    });
}

/**
 * Undoes the last mutation of the routers directory by popping the newest stack
 * level (issue #166); calling it repeatedly walks the history backwards until the
 * stack is empty. A level that matches the current directory is a dead snapshot:
 * it is dropped and the next one is tried, so a no-op mutation can never wedge the
 * stack. When no level changes anything the failure is reported as a ClientError
 * (→ 400) instead of an empty success (issue #118), and when the stack was already
 * empty the message says there is nothing left to undo (issue #141).
 */
export async function undoRouters() {
    // Issue #167: undo is a mutation too, so it serialises with save/delete and
    // first settles any rename left interrupted by a crash.
    return withRoutersLock(async () => {
        await reconcileRoutersUnlocked();
        let levels = await readLevels();
        if (!levels.length) throw new ClientError("No hay una versión anterior de los routers que deshacer.");
        let changed = false;
        while (levels.length && !changed) {
            const level = levels[levels.length - 1];
            changed = await restoreLevel(level);
            await dropLevel(level);
            levels = levels.slice(0, -1);
        }
        await writeRootMarkerMirror(levels);
        if (!changed) {
            // Only dead snapshots were left: the directory already matched every level.
            throw new ClientError("No hay cambios que deshacer: los routers ya están en esa versión.");
        }
        return { routers: await loadRouters(), revision: await routersRevision(), undos: levels.length };
    });
}

// ============================== routing.json persistence ======================

/** Only snapshots a config we know is valid, so a bad read cannot clobber a good backup.
 * A write identical to the current file carries no information; skipping the copy in
 * that case keeps a good backup alive through repeated no-op saves and resets. */
async function backupRouting(nextJson) {
    try {
        const raw = await readFile(ROUTING_FILE, "utf8");
        parseRouting(raw);
        if (typeof nextJson === "string" && raw === nextJson) return false;
        await copyFile(ROUTING_FILE, ROUTING_BAK_FILE);
        return true;
    } catch {
        return false;
    }
}

async function loadBackupRouting() {
    try {
        return mergeRouting(DEFAULT_ROUTING, parseRouting(await readFile(ROUTING_BAK_FILE, "utf8")), {
            replaceAgentEntries: true,
        });
    } catch {
        return null;
    }
}

export async function loadRouting() {
    // Healing happens in memory only: the read path never writes the file, so a
    // pre-existing routing.json with bare ids works again without being touched.
    const catalog = await detectedCatalog();
    const models = modelsFromCatalog(catalog);
    const heal = (routing) => normalizeRoutingModels(routing, models);
    let raw;
    try {
        raw = await readFile(ROUTING_FILE, "utf8");
    } catch (error) {
        // A missing file is the normal first-run case. Anything else (a lock held
        // by a scanner, a permissions blip) must not silently become the new truth.
        if (error?.code !== "ENOENT") {
            const recovered = await loadBackupRouting();
            if (recovered) return heal(recovered);
        }
        return heal(mergeRouting(defaultRoutingFor(catalog), null));
    }
    try {
        return heal(mergeRouting(DEFAULT_ROUTING, parseRouting(raw), { replaceAgentEntries: true }));
    } catch {
        // Corrupt on disk: prefer the last known-good config over generated defaults.
        const recovered = await loadBackupRouting();
        if (recovered) return heal(recovered);
        return heal(mergeRouting(defaultRoutingFor(catalog), null));
    }
}

export async function saveRouting(patch) {
    const merged = mergeRouting(await loadRouting(), patch);
    const next = normalizeRoutingModels(merged, modelsFromCatalog(await detectedCatalog()));
    const json = `${JSON.stringify(next, null, 2)}\n`;
    await backupRouting(json);
    await mkdir(dirname(ROUTING_FILE), { recursive: true });
    await writeAtomic(ROUTING_FILE, json);
    return next;
}

export async function resetRouting() {
    const catalog = await detectedCatalog();
    const defaults = normalizeRoutingModels(defaultRoutingFor(catalog), modelsFromCatalog(catalog));
    const json = `${JSON.stringify(defaults, null, 2)}\n`;
    await backupRouting(json);
    await mkdir(dirname(ROUTING_FILE), { recursive: true });
    await writeAtomic(ROUTING_FILE, json);
    return mergeRouting(defaults, null);
}

/**
 * The routing document as it would look after /reset, without touching disk.
 * The canvas uses it to preview a reset as a diff instead of a blind confirm.
 */
export async function defaultsRouting() {
    const catalog = await detectedCatalog();
    const defaults = normalizeRoutingModels(defaultRoutingFor(catalog), modelsFromCatalog(catalog));
    return mergeRouting(defaults, null);
}

/**
 * Content fingerprint of routing.json as stored on disk (not the healed
 * in-memory view, so catalog drift between load and save never fakes a
 * conflict). "absent" identifies the normal first-run state with no file.
 */
export async function routingRevision() {
    try {
        return createHash("sha256").update(await readFile(ROUTING_FILE, "utf8")).digest("hex").slice(0, 16);
    } catch {
        return "absent";
    }
}

/**
 * Single-step undo: restore the previous saved state from routing.json.bak by
 * swapping it with the current file, so a second undo replays the swap rather
 * than losing the state you just discarded. The backup is only trusted after
 * parsing it, and messages are written for people, not for logs.
 *
 * Issue #141: when the backup already matches the current file there is nothing
 * to undo. That no-op now raises a ClientError (surfaced as 400) instead of
 * silently returning 200 with an unchanged document, aligning undoRouting with
 * undoRouters and the repo's ClientError policy (#118/#124).
 */
export async function undoRouting() {
    let prevRaw;
    try {
        prevRaw = await readFile(ROUTING_BAK_FILE, "utf8");
    } catch {
        throw new ClientError("No hay una versión anterior que deshacer.");
    }
    try {
        parseRouting(prevRaw);
    } catch {
        throw new ClientError("La copia de seguridad está dañada; no se puede deshacer.");
    }
    let curRaw = null;
    try {
        curRaw = await readFile(ROUTING_FILE, "utf8");
    } catch {
        /* routing.json missing: undo just restores the backup */
    }
    if (curRaw === prevRaw)
        throw new ClientError("No hay cambios que deshacer: el enrutado ya está en esa versión.");
    await mkdir(dirname(ROUTING_FILE), { recursive: true });
    await writeAtomic(ROUTING_FILE, prevRaw);
    if (curRaw === null) await unlink(ROUTING_BAK_FILE).catch(() => {});
    else await writeFile(ROUTING_BAK_FILE, curRaw, "utf8");
    return loadRouting();
}

// The availability-table diagnostics live in routing-diagnostics.mjs; the
// facade re-exports them from there.
export { catalogDiagnostics } from "./routing-diagnostics.mjs";
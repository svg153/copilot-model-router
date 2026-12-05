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
        await rename(tmp, target);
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
 */
async function readLevels() {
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
    return (await readLevels()).length;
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
        return;
    }
    await rm(level.dir, { recursive: true, force: true });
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
    if (marker && typeof marker.to === "string" && ROUTER_NAME_RE.test(marker.to)) {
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
    if (marker && typeof marker.to === "string" && ROUTER_NAME_RE.test(marker.to)) {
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
    const error = new ClientError("Otra ventana guardó cambios en los routers antes que tú.");
    error.status = 412;
    error.routers = routers;
    error.revision = current;
    return error;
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
    if (typeof baseRevision === "string" && baseRevision) {
        const current = await routersRevision();
        if (current !== baseRevision) throw routerConflictError(current, await loadRouters());
    }
    const snapshotDir = await snapshotRouters(isRename ? "rename" : "save");
    const json = `${JSON.stringify(router, null, 2)}\n`;
    await mkdir(ROUTERS_DIR, { recursive: true });
    const target = join(ROUTERS_DIR, `${router.name}.json`);
    await writeAtomic(target, json);
    if (isRename) {
        // Drop the pre-rename file (absent is fine) and record the marker on the
        // snapshot the next undo restores, plus its root mirror, so undoRouters
        // can restore the old name and delete the new one in one step. When the
        // snapshot was skipped the marker still belongs to the top level.
        await unlink(join(ROUTERS_DIR, `${from}.json`)).catch(() => {});
        const payload = JSON.stringify({ from, to: router.name });
        await mkdir(ROUTERS_BAK_DIR, { recursive: true });
        if (snapshotDir) await writeFile(join(snapshotDir, RENAME_MARKER), payload, "utf8");
        await writeFile(join(ROUTERS_BAK_DIR, RENAME_MARKER), payload, "utf8");
    }
    return { router, revision: await routersRevision(), undos: await routersUndoDepth() };
}

export async function deleteRouter(name, { baseRevision } = {}) {
    const slug = typeof name === "string" ? name.trim() : "";
    if (!isSafeRouterName(slug)) throw new ClientError("Nombre de router inválido.");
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
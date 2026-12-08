// Routers undo snapshot commands (issue #466, verbatim split of undo-stack.mjs).
//
// Owns the write side of the bounded snapshot stack under ROUTERS_BAK_DIR: the
// stack layout constants and the snapshot / mirror / drop / restore primitives
// the mutations and recovery use. The depth-cache module state, `readLevels`
// and the capped re-scan loop stay in ./undo-stack.mjs, which imports the
// constants from here and re-exports the primitives, so undo-stack's public
// export list is exactly the one it always had.
//
// The mutual import with undo-stack.mjs (the commands need `readLevels` +
// `invalidateUndoDepthCache`; undo-stack re-exports the commands and imports the
// constants) is a safe ESM cycle: neither module runs cross-module code at load
// time — every binding is only touched inside function bodies, at call time.

import { mkdir, readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

import { isSafeRouterName } from "../routing-core.mjs";
import { writeAtomic } from "./atomic-write.mjs";
import { ROUTERS_BAK_DIR, ROUTERS_DIR, RENAME_MARKER } from "./paths.mjs";
import { fingerprintFiles, readRouterFiles } from "./router-files.mjs";
import { invalidateUndoDepthCache, readLevels } from "./undo-stack.mjs";
import { ClientError } from "../routing/errors.mjs";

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
export const LEVEL_PREFIX = "undo-";
export const LEVEL_META_FILE = ".meta";
const UNDO_STACK_LIMIT = 10;
export const LEGACY_LEVEL_ID = 0;

/**
 * @param {number} id - stack level id (LEGACY_LEVEL_ID maps to the flat backup dir).
 * @returns {string}
 */
function levelDirFor(id) {
    return id === LEGACY_LEVEL_ID ? ROUTERS_BAK_DIR : join(ROUTERS_BAK_DIR, `${LEVEL_PREFIX}${id}`);
}

/**
 * @param {string} dir
 * @returns {Promise<import("../routing/types.mjs").RenameJournal | null>}
 */
async function readLevelMarker(dir) {
    try {
        const marker = JSON.parse(await readFile(join(dir, RENAME_MARKER), "utf8"));
        return marker && typeof marker === "object" ? marker : null;
    } catch {
        return null;
    }
}

/**
 * @param {import("../routing/types.mjs").RouterFiles} a
 * @param {import("../routing/types.mjs").RouterFiles} b
 * @returns {boolean} true when both hold the same filename → content map.
 */
function sameFileSet(a, b) {
    const names = Object.keys(a);
    return names.length === Object.keys(b).length && names.every((name) => b[name] === a[name]);
}

// Issue #638: un snapshot truncado (proceso muerto a mitad del write) no debe
// poder borrar routers legítimos en un restore posterior. El .meta del nivel
// lleva el fingerprint del contenido snapshoteado; restoreLevel lo usa como
// marcador de commit: si falta el .meta o el fingerprint no cuadra, el nivel
// está incompleto o corrupto y el restore aborta sin tocar disco.
const CORRUPT_SNAPSHOT_MESSAGE =
    "El snapshot de deshacer de routers está corrupto o incompleto; no se ha modificado ningún router.";

/**
 * Valida que cada *.json del snapshot sea JSON parseable y un objeto no-nulo,
 * de modo que un fichero truncado por un crash se detecte antes de escribir o
 * borrar nada. Lanza ClientError (→ 400 curated) en el primer fichero ilegible.
 *
 * @param {import("../routing/types.mjs").RouterFiles} files
 * @returns {void}
 */
function validateSnapshotContent(files) {
    for (const content of Object.values(files)) {
        let doc;
        try {
            doc = JSON.parse(content.replace(/^\uFEFF/, ""));
        } catch {
            throw new ClientError(CORRUPT_SNAPSHOT_MESSAGE, "undo-snapshot-corrupt");
        }
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
                        throw new ClientError(CORRUPT_SNAPSHOT_MESSAGE, "undo-snapshot-corrupt");
        }
    }
}

/**
 * Lee un nivel del stack y prueba su integridad completa antes de tocar disco:
 * valida el contenido de cada router y, cuando el nivel trae .meta con
 * revision, verifica que el fingerprint recalcado cuadre (snapshot completo).
 * `verified` indica si la integridad está probada: solo un nivel verificado
 * autoriza al restore a borrar routers que el snapshot no conocía.
 *
 * @param {string} dir - directorio del nivel.
 * @returns {Promise<{ files: import("../routing/types.mjs").RouterFiles, verified: boolean }>}
 */
async function readValidatedSnapshot(dir) {
    const files = await readRouterFiles(dir);
    validateSnapshotContent(files);
    let revision = null;
    try {
        const meta = JSON.parse(await readFile(join(dir, LEVEL_META_FILE), "utf8"));
        if (meta && typeof meta === "object" && typeof meta.revision === "string") revision = meta.revision;
    } catch {
        /* sin .meta legible: la completitud no es verificable */
    }
    if (revision !== null && fingerprintFiles(files) !== revision) {
        throw new ClientError(CORRUPT_SNAPSHOT_MESSAGE, "undo-snapshot-corrupt");
    }
    return { files, verified: revision !== null };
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
 *
 * @param {string} [kind] - mutation being snapshotted (recorded in .meta).
 * @returns {Promise<string | null>} the directory the next undo will restore, or null when nothing to record.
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
    // Issue #638: cada fichero del nivel se escribe atómico (tmp + rename), así
    // un proceso que muere a mitad del snapshot nunca deja bytes truncados: o el
    // fichero completo está, o no existe. El .meta va al final y lleva el
    // fingerprint del contenido: es el marcador de commit que permite a
    // restoreLevel probar la integridad completa del nivel antes de borrar nada.
    for (const [file, content] of Object.entries(current)) {
        await writeAtomic(join(dir, file), content);
    }
    await writeAtomic(
        join(dir, LEVEL_META_FILE),
        `${JSON.stringify({ kind, timestamp: new Date().toISOString(), revision: fingerprintFiles(current) }, null, 2)}\n`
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

/**
 * Mirror at the backup root: the marker of the level the next undo will restore.
 *
 * @param {import("../routing/types.mjs").UndoLevel[]} levels - the stack, oldest first.
 * @returns {Promise<void>}
 */
export async function writeRootMarkerMirror(levels) {
    const newest = levels[levels.length - 1];
    await unlink(join(ROUTERS_BAK_DIR, RENAME_MARKER)).catch(() => {});
    if (!newest) return;
    const marker = await readLevelMarker(newest.dir);
    if (marker) {
        await mkdir(ROUTERS_BAK_DIR, { recursive: true });
        await writeAtomic(join(ROUTERS_BAK_DIR, RENAME_MARKER), JSON.stringify(marker));
    }
}

/**
 * @param {import("../routing/types.mjs").UndoLevel} level
 * @returns {Promise<void>}
 */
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
 *
 * @param {import("../routing/types.mjs").UndoLevel} level
 * @returns {Promise<boolean>} whether anything on disk changed.
 */
async function restoreLegacyLevel(level) {
    const backup = await readRouterFiles(level.dir);
    // Issue #638: valida el contenido del backup antes de tocar disco, igual que
    // el nivel moderno. El backup plano no trae .meta, así que la completitud no
    // es verificable; la semántica single-step nunca borra en bloque lo que el
    // backup no conocía, y el unlink del marker es semántica de rename.
    validateSnapshotContent(backup);
    let changed = false;
    for (const file of Object.keys(backup)) {
        const prevRaw = backup[file];
        const target = join(ROUTERS_DIR, file);
        /** @type {string | null} */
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
 *
 * @param {import("../routing/types.mjs").UndoLevel} level
 * @returns {Promise<boolean>} whether anything on disk changed.
 */
export async function restoreLevel(level) {
    if (level.legacy) return restoreLegacyLevel(level);
    // Issue #638: valida la integridad del snapshot (contenido + fingerprint del
    // .meta) ANTES de tocar disco. Un snapshot truncado o incompleto lanza
    // ClientError sin unlink; solo un nivel verificado autoriza borrar routers.
    const { files, verified } = await readValidatedSnapshot(level.dir);
    const current = await readRouterFiles(ROUTERS_DIR);
    const marker = await readLevelMarker(level.dir);
    let changed = false;
    for (const [file, content] of Object.entries(files)) {
        if (current[file] === content) continue;
        await mkdir(ROUTERS_DIR, { recursive: true });
        await writeAtomic(join(ROUTERS_DIR, file), content);
        changed = true;
    }
    // Solo eliminar archivos presentes en un snapshot válido (verificado): un
    // nivel sin .meta o con fingerprint inconsistente no autoriza unlink, para
    // no borrar routers legítimos que el proceso no llegó a snapshotear.
    if (verified) {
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
    }
    return changed;
}

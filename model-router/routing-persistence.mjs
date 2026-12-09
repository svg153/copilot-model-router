// Routing persistence (issue #84): all disk operations — load, save, reset,
// undo, revisions, router-file read/write — on top of the pure functions in
// routing-core.mjs. routing.mjs re-exports everything so existing consumers
// keep importing from one module.
//
// Issue #200 split the implementation into focused submodules under
// ./persistence/ and left this file as the stable facade. The public API and
// every behaviour are unchanged: this module still owns the routers mutations
// and the routing.json read/write/undo (the paths whose failures the
// ClientError contract and the atomic-write/fsync/rename scans assert), and it
// re-exports the rest from the submodules so existing importers — and the
// `facade === persistence` identity checks in routing-modules.test.mjs — keep
// resolving to the same functions and the same per-process state (the fs-failure
// seam, the undo-depth cache, and the serialisation lock each have exactly one
// instance shared by every importer).
//
// Submodule map:
//   persistence/paths.mjs          on-disk layout derived from COPILOT_HOME
//   persistence/atomic-write.mjs   writeAtomic + the fs-failure injection seam
//   persistence/routers-lock.mjs   the shared mutation-serialisation mutex
//   persistence/router-files.mjs   readRouterFiles / loadRouters / revision fingerprint
//   persistence/tmp-gc.mjs         orphaned writeAtomic temporary reclamation (#179/#192/#193)
//   persistence/undo-stack.mjs     bounded routers snapshot stack + undo-depth cache (#166/#196)
//   persistence/undo-commands.mjs  snapshot / restore / drop primitives of that stack (#166, split #466)
//   persistence/rename-journal.mjs write-ahead rename journal + journaled commit (#180)
//   persistence/recovery.mjs       startup/mutation reconcile (#178)

import { copyFile, mkdir, readFile, unlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import {
    assertValidModelPins,
    ClientError,
    DEFAULT_ROUTING,
    detectedCatalog,
    defaultRoutingFor,
    findInvalidModelPins,
    isSafeRouterName,
    mergeRouting,
    modelsFromCatalog,
    normalizeRouterDoc,
    normalizeRoutingModels,
    parseRouting,
} from "./routing-core.mjs";

import { writeAtomic } from "./persistence/atomic-write.mjs";
import { RENAME_MARKER, ROUTERS_BAK_DIR, ROUTERS_DIR, ROUTING_BAK_FILE, ROUTING_CORRUPT_FILE, ROUTING_FILE } from "./persistence/paths.mjs";
import { loadRouters, routersRevision } from "./persistence/router-files.mjs";
import { commitJournaledRename } from "./persistence/rename-journal.mjs";
import { reconcileRoutersUnlocked } from "./persistence/recovery.mjs";
import { withRoutersLock } from "./persistence/routers-lock.mjs";
import { dropLevel, readLevels, restoreLevel, routersUndoDepth, snapshotRouters, writeRootMarkerMirror } from "./persistence/undo-stack.mjs";
import { findRouterDrift } from "./routing/drift.mjs";

// ---- public API re-exported from the submodules (identity is preserved) ------
export { ARTIFACT_DIR } from "./persistence/paths.mjs";
export { readRouterFiles } from "./persistence/router-files.mjs";
export { injectFsFailure, clearInjectedFsFailure } from "./persistence/atomic-write.mjs";
export { withRoutingLock, ROUTING_LOCK_FILE } from "./persistence/routing-lock.mjs";
export { gcOrphanedTmpFiles } from "./persistence/tmp-gc.mjs";
export { routersUndoStack, undoDepthScanStats, resetUndoDepthStats } from "./persistence/undo-stack.mjs";
export { reconcileRouters } from "./persistence/recovery.mjs";

// Names the facade both uses internally and re-exports unchanged.
export { ROUTERS_DIR, ROUTERS_BAK_DIR, ROUTING_FILE, ROUTING_BAK_FILE, loadRouters, routersRevision, routersUndoDepth };

function routerConflictError(current, routers) {
    // Issue #182/#823: honest wording. The revision check reads the on-disk
    // fingerprint inside the cross-process routers lock (#823), so two writers
    // carrying the same revision can no longer interleave their check-then-write
    // windows across separate processes: the loser waits for the lock, re-checks
    // the revision at the commit point and reliably receives this 412.
    // Issue #703: the message is neutral English, matching the fixed wire text the
    // server layer sends (server/http.mjs REVISION_CONFLICT_ERROR); the canvas
    // localizes via the "revision-conflict" code, so no Spanish ships on the wire.
    // The conflict payload rides on the error as extra fields; declared here so
    // checkJs sees the widened shape without touching runtime behaviour.
    const error = /** @type {import("./routing-core.mjs").ClientError & { status?: number; routers?: unknown; revision?: string }} */ (
        new ClientError("Another write saved changes to the routers before you; reload and retry.", "revision-conflict")
    );
    error.status = 412;
    error.routers = routers;
    error.revision = current;
    return error;
}

/**
 * @param {any} doc - raw router document.
 * @param {{ baseRevision?: string; originalName?: string }} [options]
 */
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
    if (isRename && !isSafeRouterName(from)) throw new ClientError("Nombre de router inválido.", "invalid-router-name");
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
            if (snapshotDir) await writeAtomic(join(snapshotDir, RENAME_MARKER), payload);
            await writeAtomic(join(ROUTERS_BAK_DIR, RENAME_MARKER), payload);
        } else {
            await writeAtomic(join(ROUTERS_DIR, `${router.name}.json`), json);
        }
        return { router, revision: await routersRevision(), undos: await routersUndoDepth() };
    });
}

/**
 * @param {string} name
 * @param {{ baseRevision?: string }} [options]
 */
export async function deleteRouter(name, { baseRevision } = {}) {
    const slug = typeof name === "string" ? name.trim() : "";
    if (!isSafeRouterName(slug)) throw new ClientError("Nombre de router inválido.", "invalid-router-name");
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
            throw new ClientError(`No existe el router «${slug}».`, "router-not-found");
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
        if (!levels.length) throw new ClientError("No hay una versión anterior de los routers que deshacer.", "no-undo-snapshot");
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
            throw new ClientError("No hay cambios que deshacer: los routers ya están en esa versión.", "undo-noop");
        }
        return { routers: await loadRouters(), revision: await routersRevision(), undos: levels.length };
    });
}

// ============================== routing.json persistence ======================

/** Only snapshots a config we know is valid, so a bad read cannot clobber a good backup.
 * A write identical to the current file carries no information; skipping the copy in
 * that case keeps a good backup alive through repeated no-op saves and resets. */
async function backupRouting(nextJson) {
    let raw;
    try {
        raw = await readFile(ROUTING_FILE, "utf8");
    } catch {
        return false; // missing or unreadable: there is nothing valid to back up
    }
    try {
        parseRouting(raw);
    } catch {
        // Issue #843: the current file is corrupt. Quarantine its exact bytes in
        // routing.json.corrupt BEFORE any write can replace them, so corruption
        // is never destroyed without an explicit, inspectable copy (no silent
        // data loss). If the quarantine copy itself fails the error propagates:
        // failing the save is better than overwriting bytes we could not keep.
        await copyFile(ROUTING_FILE, ROUTING_CORRUPT_FILE);
        warnCorruptRoutingOnce("routing.json está dañado; sus bytes se han conservado en routing.json.corrupt antes de sobrescribirlo.");
        return false;
    }
    if (typeof nextJson === "string" && raw === nextJson) return false;
    await copyFile(ROUTING_FILE, ROUTING_BAK_FILE);
    return true;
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

// Issue #388: pins already on disk that the catalog cannot confirm are kept
// and warned once per process instead of rejected — legacy state the user has
// not touched yet must not block every unrelated save.
const warnedInvalidPins = new Set();

// Issue #843: safe-mode diagnostics. A corrupt/unreadable routing.json degrades
// to the backup or the defaults, but the degradation must not be silent: one
// warning per process tells the user what happened and how to recover.
let warnedCorruptRouting = false;

function warnCorruptRoutingOnce(detail) {
    if (warnedCorruptRouting) return;
    warnedCorruptRouting = true;
    console.warn(`[model-router] ${detail}`);
}

/** Test seam: forgets which unresolvable pins were already warned about (#388)
 * and resets the once-per-process corrupt-routing warning (#843). */
export function resetInvalidPinWarnings() {
    warnedInvalidPins.clear();
    warnedCorruptRouting = false;
}

/**
 * @param {import("./routing/types.mjs").CatalogProvider[]} [catalog] - a catalog
 *   resolved by the caller (issue #710). Resolving it here means the routing
 *   lock's critical section can block on the extension's catalog loader (real
 *   I/O); callers that hold withRoutingLock should pre-resolve and pass it in.
 * @returns {Promise<import("./routing/types.mjs").RoutingConfig>} the healed routing document.
 */
export async function loadRouting(catalog) {
    // Healing happens in memory only: the read path never writes the file, so a
    // pre-existing routing.json with bare ids works again without being touched.
    const cat = catalog !== undefined ? catalog : await detectedCatalog();
    const models = modelsFromCatalog(cat);
    const heal = (routing) => {
        const healed = normalizeRoutingModels(routing, models);
        // Issue #388: after healing, any pin the catalog still cannot confirm
        // (unknown or ambiguous bare id) is surfaced once, not silently kept.
        for (const { where, id } of findInvalidModelPins(healed, models)) {
            const key = `${where}:${id}`;
            if (!warnedInvalidPins.has(key)) {
                warnedInvalidPins.add(key);
                console.warn(`[model-router] Pin de modelo «${id}» en ${where} no lo confirma el catálogo actual; se conserva tal cual (corrígelo desde el panel de routing).`);
            }
        }
        return healed;
    };
    let raw;
    try {
        raw = await readFile(ROUTING_FILE, "utf8");
    } catch (error) {
        // A missing file is the normal first-run case. Anything else (a lock held
        // by a scanner, a permissions blip) must not silently become the new truth.
        if (error?.code !== "ENOENT") {
            // Issue #843: unreadable file — degrade safely, but say so once.
            warnCorruptRoutingOnce("routing.json no se pudo leer; el servidor continúa en modo seguro con la última copia válida (routing.json.bak) o los valores por defecto.");
            const recovered = await loadBackupRouting();
            if (recovered) return heal(recovered);
        }
        return heal(mergeRouting(defaultRoutingFor(cat), null));
    }
    try {
        return heal(mergeRouting(DEFAULT_ROUTING, parseRouting(raw), { replaceAgentEntries: true }));
    } catch {
        // Corrupt on disk: prefer the last known-good config over generated defaults.
        const recovered = await loadBackupRouting();
        // Issue #843: safe mode must be visible, never silent.
        warnCorruptRoutingOnce(recovered
            ? "routing.json está dañado; modo seguro: se restauró la última copia válida (routing.json.bak). Restaura o corrige tu configuración desde el panel de routing."
            : "routing.json está dañado y no hay copia de seguridad válida; modo seguro: se usan los valores por defecto. Restaura tu configuración desde el panel de routing o copiando artifacts/routing.json.bak sobre routing.json.");
        if (recovered) return heal(recovered);
        return heal(mergeRouting(defaultRoutingFor(cat), null));
    }
}

/**
 * @param {object} patch - the routing patch to merge on top of the current state.
 * @param {import("./routing/types.mjs").CatalogProvider[]} [catalog] - a catalog
 *   resolved by the caller outside the routing lock (issue #710); see loadRouting.
 */
export async function saveRouting(patch, catalog) {
    const cat = catalog !== undefined ? catalog : await detectedCatalog();
    const models = modelsFromCatalog(cat);
    // Issue #388: only the incoming patch is validated, so invalid new pins are
    // rejected with a clear error while pre-existing invalid pins on disk keep
    // loading (warned) instead of blocking every unrelated save.
    assertValidModelPins(patch, models);
    const merged = mergeRouting(await loadRouting(cat), patch);
    const next = normalizeRoutingModels(merged, models);
    const json = `${JSON.stringify(next, null, 2)}\n`;
    await backupRouting(json);
    await mkdir(dirname(ROUTING_FILE), { recursive: true });
    await writeAtomic(ROUTING_FILE, json);
    return next;
}

/**
 * @param {import("./routing/types.mjs").CatalogProvider[]} [catalog] - a catalog
 *   resolved by the caller outside the routing lock (issue #710); see loadRouting.
 */
export async function resetRouting(catalog) {
    const cat = catalog !== undefined ? catalog : await detectedCatalog();
    const defaults = normalizeRoutingModels(defaultRoutingFor(cat), modelsFromCatalog(cat));
    const json = `${JSON.stringify(defaults, null, 2)}\n`;
    await backupRouting(json);
    await mkdir(dirname(ROUTING_FILE), { recursive: true });
    await writeAtomic(ROUTING_FILE, json);
    return mergeRouting(defaults, null);
}

/**
 * Writes a full routing document (replaces routing.json entirely, no merge).
 * Used by profile import (issue #642) where the imported config must land
 * verbatim rather than being merged field-by-field into the current state.
 *
 * @param {import("./routing/types.mjs").RoutingConfig} document - the full routing config to write.
 * @param {import("./routing/types.mjs").CatalogProvider[]} [catalog] - a catalog
 *   resolved by the caller outside the routing lock (issue #710); see loadRouting.
 * @returns {Promise<import("./routing/types.mjs").RoutingConfig>} the written document (merged with null = identity).
 */
export async function writeRoutingDocument(document, catalog) {
    const cat = catalog !== undefined ? catalog : await detectedCatalog();
    const models = modelsFromCatalog(cat);
    const normalized = normalizeRoutingModels(document, models);
    const json = `${JSON.stringify(normalized, null, 2)}\n`;
    await backupRouting(json);
    await mkdir(dirname(ROUTING_FILE), { recursive: true });
    await writeAtomic(ROUTING_FILE, json);
    return mergeRouting(normalized, null);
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
 *
 * @param {import("./routing/types.mjs").CatalogProvider[]} [catalog] - a catalog
 *   resolved by the caller outside the routing lock (issue #710); it only feeds
 *   the final healing read — the swap itself is catalog-independent.
 */
export async function undoRouting(catalog) {
    let prevRaw;
    try {
        prevRaw = await readFile(ROUTING_BAK_FILE, "utf8");
    } catch {
        throw new ClientError("No hay una versión anterior que deshacer.", "no-undo-backup");
    }
    try {
        parseRouting(prevRaw);
    } catch {
        throw new ClientError("La copia de seguridad está dañada; no se puede deshacer.", "undo-backup-corrupt");
    }
    let curRaw = null;
    try {
        curRaw = await readFile(ROUTING_FILE, "utf8");
    } catch {
        /* routing.json missing: undo just restores the backup */
    }
    if (curRaw === prevRaw)
        throw new ClientError("No hay cambios que deshacer: el enrutado ya está en esa versión.", "undo-noop");
    // Issue #843: if the current file is corrupt, its bytes are quarantined and
    // are NOT copied into routing.json.bak — a good backup must never be
    // replaced by garbage the undo is meant to replace.
    let corruptCurrent = false;
    if (curRaw !== null) {
        try {
            parseRouting(curRaw);
        } catch {
            corruptCurrent = true;
            await copyFile(ROUTING_FILE, ROUTING_CORRUPT_FILE);
            warnCorruptRoutingOnce("routing.json está dañado; sus bytes se han conservado en routing.json.corrupt antes de que el undo lo reemplace.");
        }
    }
    await mkdir(dirname(ROUTING_FILE), { recursive: true });
    await writeAtomic(ROUTING_FILE, prevRaw);
    // Issue #639: the swap-back of the replaced file into routing.json.bak goes
    // through writeAtomic (tmp + rename) like every other persistence write, so
    // a crash mid-copy leaves the previous backup byte-for-byte intact instead
    // of a truncated file that would corrupt the next undo's restore.
    if (curRaw === null || corruptCurrent) await unlink(ROUTING_BAK_FILE).catch(() => {});
    else await writeAtomic(ROUTING_BAK_FILE, curRaw);
    return loadRouting(catalog);
}

// ---- Issue #878: opt-in stale-model-id drift check ---------------------------
// Detection is opt-in and TTL-cached: routerDecide never calls it (the hot path
// only touches loadRouting/loadRouters). The dedicated GET /routers/drift
// endpoint and this API are the only entry points, and the result is cached for
// ROUTER_DRIFT_TTL_MS so repeated canvas/CI polls cannot turn the catalog
// loader into a per-request dependency.

export const ROUTER_DRIFT_TTL_MS = 60_000;

let routerDriftCache = null; // { value, at } — module-level on purpose: one cache per process

/** Drops the cached drift result (tests, and any caller that just changed the catalog). */
export function resetRouterDriftCache() {
    routerDriftCache = null;
}

/**
 * Issue #878: checks the saved routers for model ids the live catalog can no
 * longer confirm. Opt-in: nothing calls this automatically. Cached per
 * `ttlMs` (default ROUTER_DRIFT_TTL_MS); `force: true` re-reads the catalog and
 * the routers directory. An empty catalog yields `checked: false` — strict
 * no-op, never a false alarm.
 *
 * @param {{ ttlMs?: number, force?: boolean, now?: () => number }} [options]
 * @returns {Promise<{ checked: boolean, stale: unknown[], fromCache: boolean, checkedAt: number }>}
 */
export async function checkRouterDrift({ ttlMs = ROUTER_DRIFT_TTL_MS, force = false, now = () => Date.now() } = {}) {
    const at = now();
    if (!force && routerDriftCache && at - routerDriftCache.at < ttlMs) {
        return { ...routerDriftCache.value, fromCache: true, checkedAt: routerDriftCache.at };
    }
    const [routers, providers] = await Promise.all([loadRouters(), detectedCatalog()]);
    const value = findRouterDrift(routers, modelsFromCatalog(providers));
    routerDriftCache = { value, at };
    return { ...value, fromCache: false, checkedAt: at };
}

// The availability-table diagnostics live in routing-diagnostics.mjs; the
// facade re-exports them from there.
export { catalogDiagnostics } from "./routing-diagnostics.mjs";

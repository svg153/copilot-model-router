// Routing persistence (issue #84): all disk operations — load, save, reset,
// undo, revisions, router-file read/write — on top of the pure functions in
// routing-core.mjs. routing.mjs re-exports everything so existing consumers
// keep importing from one module.

import { copyFile, mkdir, open, readdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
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
// directory, single-step undo, optimistic 412 on stale baseRevision.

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

/**
 * Content fingerprint of the whole routers directory (sorted filename +
 * content), so one revision covers every router the way routingRevision
 * covers routing.json. "absent" is the normal first-run state.
 */
export async function routersRevision() {
    const files = await readRouterFiles(ROUTERS_DIR);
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
 * Single-step undo backup for the whole routers directory, mirroring
 * routing.json.bak: snapshot the current files before each mutation, and skip
 * the snapshot when it would be identical so a no-op write cannot clobber a
 * good backup (same lesson as backupRouting). Routers created after the
 * snapshot are not removed by an undo; that is the documented single-step limit.
 * A rename marker belongs to the mutation that wrote it, so every new snapshot
 * clears it first: a stale marker must never delete a file this snapshot did not
 * create (issue #146).
 */
async function snapshotRouters() {
    await unlink(join(ROUTERS_BAK_DIR, RENAME_MARKER)).catch(() => {});
    const current = await readRouterFiles(ROUTERS_DIR);
    const backup = await readRouterFiles(ROUTERS_BAK_DIR);
    const same =
        Object.keys(current).length === Object.keys(backup).length &&
        Object.keys(current).every((file) => backup[file] === current[file]);
    if (same) return;
    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    for (const file of Object.keys(backup)) await unlink(join(ROUTERS_BAK_DIR, file)).catch(() => {});
    for (const [file, content] of Object.entries(current)) {
        await writeFile(join(ROUTERS_BAK_DIR, file), content, "utf8");
    }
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
    await snapshotRouters();
    const json = `${JSON.stringify(router, null, 2)}\n`;
    await mkdir(ROUTERS_DIR, { recursive: true });
    const target = join(ROUTERS_DIR, `${router.name}.json`);
    await writeAtomic(target, json);
    if (isRename) {
        // Drop the pre-rename file (absent is fine) and leave the marker so
        // undoRouters can restore the old name and delete the new one in one step.
        await unlink(join(ROUTERS_DIR, `${from}.json`)).catch(() => {});
        await mkdir(ROUTERS_BAK_DIR, { recursive: true });
        await writeFile(join(ROUTERS_BAK_DIR, RENAME_MARKER), JSON.stringify({ from, to: router.name }), "utf8");
    }
    return { router, revision: await routersRevision() };
}

export async function deleteRouter(name, { baseRevision } = {}) {
    const slug = typeof name === "string" ? name.trim() : "";
    if (!isSafeRouterName(slug)) throw new ClientError("Nombre de router inválido.");
    if (typeof baseRevision === "string" && baseRevision) {
        const current = await routersRevision();
        if (current !== baseRevision) throw routerConflictError(current, await loadRouters());
    }
    await snapshotRouters();
    try {
        await unlink(join(ROUTERS_DIR, `${slug}.json`));
    } catch {
        throw new ClientError(`No existe el router «${slug}».`);
    }
    return { revision: await routersRevision() };
}

/**
 * Restores the snapshot taken before the last mutation, one file at a time (swap, like undoRouting).
 * The swap only carries a second step when the last change was a save: undoing a delete puts the
 * file back and leaves nothing to swap, so a follow-up undo would be a silent no-op. That case now
 * raises a ClientError instead of returning an empty success (issue #118).
 */
export async function undoRouters() {
    const backup = await readRouterFiles(ROUTERS_BAK_DIR);
    const files = Object.keys(backup);
    if (!files.length) throw new ClientError("No hay una versión anterior de los routers que deshacer.");
    let changed = false;
    for (const file of files) {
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
        if (curRaw === null) await unlink(join(ROUTERS_BAK_DIR, file)).catch(() => {});
        else await writeFile(join(ROUTERS_BAK_DIR, file), curRaw, "utf8");
    }
    // Issue #146: the file a rename created has no counterpart in the backup, so
    // the swap above cannot remove it. The marker written at rename time says
    // which file to drop; the marker itself is always consumed here, even when
    // the undo then reports "no changes", so it can never go stale.
    let marker = null;
    try {
        marker = JSON.parse(await readFile(join(ROUTERS_BAK_DIR, RENAME_MARKER), "utf8"));
    } catch {
        /* no marker: the last mutation was a plain save or a delete */
    }
    await unlink(join(ROUTERS_BAK_DIR, RENAME_MARKER)).catch(() => {});
    if (marker && typeof marker.to === "string" && isSafeRouterName(marker.to)) {
        try {
            await unlink(join(ROUTERS_DIR, `${marker.to}.json`));
            changed = true;
        } catch {
            /* the renamed file is already gone: nothing to remove */
        }
    }
    // Every backed-up file already matches the current state (the restored delete
    // is back, the rest were never touched): there is nothing to swap. Report it
    // explicitly instead of returning 200 with an unchanged directory.
    if (!changed)
        throw new ClientError("No hay cambios que deshacer: los routers ya están en esa versión.");
    return { routers: await loadRouters(), revision: await routersRevision() };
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
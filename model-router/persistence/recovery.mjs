// Rename-recovery reconciliation (issue #200, extracted verbatim from
// routing-persistence.mjs).
//
// Converges the routers directory after a process died mid-rename or mid-write:
// settles every pending journal, then runs the tmp GC over both the routers and
// artifact directories, and finally invalidates the cached undo depth. Runs under
// the shared serialisation lock. server.mjs's startServer() awaits reconcileRouters
// at every boot (issue #178); each mutation calls reconcileRoutersUnlocked at its
// head while already holding the lock.

import { dirname } from "node:path";

import { gcOrphanedTmpFiles } from "./tmp-gc.mjs";
import { ROUTERS_DIR, ROUTING_FILE } from "./paths.mjs";
import { loadRouters, routersRevision } from "./router-files.mjs";
import { finaliseRenameJournal, listRenameJournals } from "./rename-journal.mjs";
import { withRoutersLock } from "./routers-lock.mjs";
import { invalidateUndoDepthCache } from "./undo-stack.mjs";

/**
 * Resolves every interrupted rename. Call only while holding the routers lock.
 *
 * @returns {Promise<void>}
 */
export async function reconcileRoutersUnlocked() {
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
 *
 * @returns {Promise<{ routers: import("../routing/types.mjs").RouterDoc[]; revision: string }>}
 */
export async function reconcileRouters() {
    await withRoutersLock(reconcileRoutersUnlocked);
    return { routers: await loadRouters(), revision: await routersRevision() };
}

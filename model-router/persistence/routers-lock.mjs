// Routers mutation serialisation lock (issue #200, extracted verbatim from
// routing-persistence.mjs; cross-process layer added by issue #823).
//
// Two layers, in this order:
//   1. an in-process promise-chain mutex shared by every routers mutation and by
//      reconcile, so the optimistic baseRevision check and the write that follows
//      are one indivisible step within THIS process (#167/#200);
//   2. a cross-process lock file next to ROUTERS_DIR (`${ROUTERS_DIR}.lock`),
//      implemented by persistence/routing-lock.mjs (exclusive-create `open(...,
//      "wx")`, holder PID + liveness probe, stale TTL, ownership-checked
//      release) — the same mechanism #523 added for routing.json.
//
// The composition closes the #182 limitation for `routers/`: the in-process
// mutex runs OUTSIDE the file lock, so a process never contends with its own
// lock; once the mutex hands a task over, the file lock makes the
// read-then-write window atomic across processes too. Two canvas processes
// carrying the same baseRevision can no longer both pass the revision check —
// the loser waits for the lock, re-checks the revision at the commit point and
// receives the 412. `reconcileRoutersUnlocked()` settles rename journals under
// the same cross-process guarantee.
//
// Graceful fallback (issue #823 spec): if the lock file cannot be created for
// environmental reasons (permission-family error), `withRoutersLock` warns once
// and proceeds with the in-process mutex only — a locked-down directory must
// never block a legitimate mutation.

import { withRoutingLock } from "./routing-lock.mjs";
import { ROUTERS_DIR } from "./paths.mjs";

/** Cross-process lock file: sits next to ROUTERS_DIR, mirroring `${ROUTING_FILE}.lock`. */
export const ROUTERS_LOCK_FILE = `${ROUTERS_DIR}.lock`;

let routersLockTail = Promise.resolve();

/**
 * Serialises routers mutations within this process and across processes: `task`
 * starts once every earlier in-flight mutation settled AND this process holds
 * the ROUTERS_DIR lock file.
 *
 * @param {() => any} task
 * @returns {Promise<any>} resolves/rejects with `task`'s outcome.
 */
export function withRoutersLock(task) {
    const run = routersLockTail.then(() => withRoutingLock(task, {
        lockFile: ROUTERS_LOCK_FILE,
        busyMessage: "Otra escritura de routers está en curso; espera un momento y vuelve a intentarlo.",
        fallbackToInProcess: true,
    }));
    // A failed mutation must never wedge the chain: swallow before chaining,
    // while the caller still sees the rejection through `run`.
    routersLockTail = run.catch(() => {});
    return run;
}

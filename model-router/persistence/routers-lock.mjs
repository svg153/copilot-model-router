// Routers mutation serialisation lock (issue #200, extracted verbatim from
// routing-persistence.mjs).
//
// A single in-process promise-chain mutex shared by every routers mutation and by
// reconcile, so the optimistic baseRevision check and the write that follows are
// one indivisible step. Leaf module: no fs imports, no other persistence deps, so
// both the facade and recovery can depend on the SAME lock tail.
//
// LIMITATION (issue #182, documented instead of locked): `withRoutersLock` is a
// JavaScript promise chain, so it serialises mutations of THIS process only. Each
// canvas process owns its own ROUTERS_DIR. Two separate processes carrying the
// same baseRevision can both pass the revision check inside the read-then-write
// window between `routersRevision()` and the write, and the second silently
// overwrites the first: the 412 is best-effort across processes. The same applies
// to `reconcileRoutersUnlocked()`, which settles rename journals found on disk
// even when another process wrote them mid-operation. A cross-process lock file
// was deliberately NOT added: no reproducible two-process clobber test exists that
// a lock would make deterministic, and a stale-lock failure mode would be worse
// than the narrow race it closes.

let routersLockTail = Promise.resolve();

/**
 * Serialises routers mutations: `task` starts once every earlier one settled.
 *
 * @param {() => any} task
 * @returns {Promise<any>} resolves/rejects with `task`'s outcome.
 */
export function withRoutersLock(task) {
    const run = routersLockTail.then(() => task());
    // A failed mutation must never wedge the chain: swallow before chaining,
    // while the caller still sees the rejection through `run`.
    routersLockTail = run.catch(() => {});
    return run;
}

// Atomic write + fs-failure injection seam (issue #200, extracted verbatim from
// routing-persistence.mjs).
//
// Everything that touches the disk through the injactable wrappers lives here so
// the seam's `fsFail` module-state stays a single shared instance: writeAtomic,
// the journaled-rename commit, and recovery all resolve the SAME fsRename /
// fsWriteFile / fsUnlink, which is what makes the crash-recovery suite able to
// arm one failure per call site.

import { open, rename, unlink, writeFile } from "node:fs/promises";

import { readFlag, isTestEnv } from "../routing/env.mjs";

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
//
// Double gate (issue #462): the seam ALSO requires `NODE_ENV === "test"`.
// A user who accidentally sets COPILOT_ROUTER_FS_INJECTION=1 in their shell
// still cannot arm a failure outside the test runner, because NODE_ENV is
// never "test" in a production runtime. The test script in package.json sets
// NODE_ENV=test cross-platform via scripts/run-tests.mjs.
/**
 * The armed one-shot injection (#180/#310), or null while the seam is disarmed.
 * @type {{ fsName: string; pathIncludes: string | ((path: string) => boolean); fired: boolean; code?: string; message?: string } | null}
 */
let fsFail = null;

/**
 * @returns {boolean} whether the double-gated injection seam is armed.
 */
function fsInjectionEnabled() {
    return readFlag("COPILOT_ROUTER_FS_INJECTION") && isTestEnv();
}

/** Arm a one-shot failure of `fsName` for the next call whose first string
 *  argument matches `pathIncludes` (a substring, or a predicate on the path).
 *  The arm is consumed by the FIRST call that matches; it never leaks: the
 *  wrappers clear it once fired, and `fsFail` is module-private.
 *
 *  Issue #310: the optional `opts` selects the errno the simulated failure
 *  carries, so the persistence-error suite can reproduce a disk-full write
 *  (`{ code: "ENOSPC" }`), a permission-denied rename
 *  (`{ code: "EACCES" | "EPERM" }`), etc. Both fields default to the original
 *  #180 behaviour (code `EIO`, message "inyección de fallo #180 en <fsName>"),
 *  so every existing 2-arg caller — and the crash-recovery suite's message /
 *  code assertions — is byte-for-byte unchanged.
 *  TEST SEAM ONLY: a no-op unless COPILOT_ROUTER_FS_INJECTION === "1" AND
  *  NODE_ENV === "test" (#198 + #462 double gate).
 *
 * @param {string} fsName - one of "writeFile" | "rename" | "unlink".
 * @param {string | ((path: string) => boolean)} pathIncludes
 * @param {{ code?: string; message?: string }} [opts] - #310 errno/message override.
 * @returns {void}
 */
export function injectFsFailure(fsName, pathIncludes, opts) {
    if (!fsInjectionEnabled()) return;
    fsFail = {
        fsName,
        pathIncludes,
        fired: false,
        code: opts?.code,
        message: opts?.message,
    };
}

/**
 * Disarm a pending injection that never matched, so it cannot leak into a later call.
 * TEST SEAM ONLY: a no-op unless COPILOT_ROUTER_FS_INJECTION === "1" AND
 * NODE_ENV === "test" (#198 + #462 double gate).
 *
 * @returns {void}
 */
export function clearInjectedFsFailure() {
    if (!fsInjectionEnabled()) return;
    fsFail = null;
}

/**
 * @param {string} fsName
 * @param {any[]} args - the wrapper call's arguments (args[0] is matched against the arm).
 * @returns {Promise<never> | undefined} the armed rejection, or undefined to fall through.
 */
function maybeFail(fsName, args) {
    if (fsFail && !fsFail.fired && fsFail.fsName === fsName) {
        const target = String(args[0] ?? "");
        const hit = typeof fsFail.pathIncludes === "function"
            ? fsFail.pathIncludes(target)
            : target.includes(fsFail.pathIncludes);
        if (hit) {
            fsFail.fired = true;
            // #310: the armed errno (ENOSPC/EACCES/EPERM/…) when provided, else
            // the original #180 EIO. Either way a caller can branch on `.code`.
            const err = /** @type {NodeJS.ErrnoException} */ (
                new Error(fsFail.message ?? `inyección de fallo #180 en ${fsName}`)
            );
            err.code = fsFail.code ?? "EIO";
            return Promise.reject(err);
        }
    }
    return undefined;
}

// The cast to a rest-signature keeps the wrappers transparent pass-throughs of
// the node:fs/promises bindings (whose overloads reject a non-tuple spread) —
// the seam must not narrow what production callers may pass.
/** @type {(...args: any[]) => Promise<any>} */
const writeFileRest = writeFile;
/** @type {(...args: any[]) => Promise<any>} */
const renameRest = rename;
/** @type {(...args: any[]) => Promise<any>} */
const unlinkRest = unlink;
export const fsWriteFile = (...args) => maybeFail("writeFile", args) ?? writeFileRest(...args);
export const fsRename = (...args) => maybeFail("rename", args) ?? renameRest(...args);
export const fsUnlink = (...args) => maybeFail("unlink", args) ?? unlinkRest(...args);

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
 *
 * Double gate (issue #462): like the fs-injection seam, COPILOT_ROUTER_FSYNC
 * also requires NODE_ENV === "test". The test runner sets this via
 * scripts/run-tests.mjs.
 */
let tmpSeq = 0;

/**
 * @returns {boolean} whether COPILOT_ROUTER_FSYNC=1 arms the fsync path.
 */
function fsyncRequested() {
    return readFlag("COPILOT_ROUTER_FSYNC") && isTestEnv();
}

/**
 * @param {string} target
 * @param {string} data
 * @returns {Promise<void>}
 */
export async function writeAtomic(target, data) {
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
            // #310: routed through the injectable wrapper (a no-op in production)
            // so the persistence-error suite can simulate an ENOSPC disk-full at
            // the write step, exactly as it already can at the rename step.
            await fsWriteFile(tmp, data, "utf8");
        }
        await fsRename(tmp, target);
        landed = true;
    } finally {
        // Only a transient lock (Windows EPERM/EBUSY) reaches here: drop our own
        // unique tmp so a failed write never strands a stale file next to the target.
        if (!landed) await unlink(tmp).catch(() => {});
    }
}

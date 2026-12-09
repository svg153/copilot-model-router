// Cross-process mutation lock for routing.json (issue #523).
//
// Companion to persistence/routers-lock.mjs, which serialises routers mutations
// WITHIN one process (a promise-chain mutex). routing.json mutations arrive at
// several loopback servers at once — every canvas instance boots its own over the
// same artifacts directory — so a promise mutex cannot serialise them and the
// 412 optimistic-concurrency check stayed best-effort across processes (#182).
// This module closes that gap for the routing.json write path: an atomic lock
// file (`open(..., "wx")`, exclusive-create on every platform) next to
// routing.json, carrying the holder PID and creation time.
//
// Failure modes, in order of likelihood:
//   - normal hand-off: the holder releases (unlink) in a finally block; waiters
//     poll every POLL_MS and proceed in arrival order.
//   - crashed holder: the next acquirer probes the PID with `process.kill(pid, 0)`;
//     ESRCH means the process is gone and the lock is reaped, so a killed process
//     never deadlocks the directory. EPERM means the PID exists but belongs to
//     another user: treated as alive.
//   - hung holder or reused PID: a TTL backstop (STALE_MS) reaps any lock older
//     than the longest legitimate write window, so the lock can never wedge
//     permanently even when the PID probe lies.
//   - two reapers racing: the stale verdict is computed immediately before the
//     unlink, which shrinks the window to microseconds; and release only unlinks
//     a lock whose recorded PID is this process's, so a TTL-reaped-and-re-granted
//     lock is never deleted from under its new holder. A wrongly reaped lock is
//     re-acquirable, so the worst case is one extra serialised write, never a wedge.
//
// The lock covers the read-then-write window of the HTTP handlers (revision check
// plus the routing.json write), never the notification/SSE steps, so the window
// another process waits on stays as short as the disk write itself.

import { open, readFile, stat, unlink } from "node:fs/promises";

import { ClientError } from "../routing-core.mjs";
import { ROUTING_FILE } from "./paths.mjs";

/** Lock file path: sits next to routing.json inside the artifacts directory. */
export const ROUTING_LOCK_FILE = `${ROUTING_FILE}.lock`;

// Tunables. The timeout must exceed the slowest legitimate hold (a local file
// write plus catalog-derived normalisation); the TTL only has to exceed it, so a
// genuinely stuck holder is reaped before waiters give up.
const ACQUIRE_TIMEOUT_MS = 10_000;
const POLL_MS = 25;
const STALE_MS = 30_000;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * True when the PID names a live process: signal 0 is the portable existence
 * probe (Node emulates it on Windows). EPERM — the process exists but this user
 * cannot signal it — counts as alive; anything else that throws means gone.
 *
 * @param {unknown} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
    if (!Number.isInteger(pid) || Number(pid) <= 0) return false;
    try {
        process.kill(Number(pid), 0);
        return true;
    } catch (error) {
        return error?.code === "EPERM";
    }
}

/**
 * Stale verdict for an existing lock file: its owner PID is dead, or the file is
 * older than `staleMs` (TTL backstop for hung holders and reused PIDs). A lock
 * that vanished or cannot be read at all counts as stale — whoever held it is
 * already gone or rewriting it.
 *
 * @param {string} lockFile
 * @param {number} staleMs
 * @returns {Promise<boolean>}
 */
async function lockIsStale(lockFile, staleMs) {
    let pid = null;
    try {
        const raw = await readFile(lockFile, "utf8");
        try {
            pid = JSON.parse(raw).pid;
        } catch {
            pid = null; // partially written or foreign content: fall back to the TTL.
        }
    } catch {
        return true;
    }
    if (typeof pid === "number" && !pidAlive(pid)) return true;
    try {
        const info = await stat(lockFile);
        return Date.now() - info.mtimeMs > staleMs;
    } catch {
        return true;
    }
}

// Error codes that mean the lock file CANNOT exist here for environmental
// reasons (read-only media, no permission, path occupied by a directory), not
// because another writer holds it. With `fallbackToInProcess` the lock degrades
// to a warn and the caller proceeds unshared (issue #823 spec: a lock that
// cannot be created must never block a legitimate mutation).
const UNAVAILABLE_CODES = new Set(["EACCES", "EPERM", "EROFS", "ENOTSUP", "EISDIR"]);
const warnedLockFiles = new Set();

/**
 * Takes the lock file, reaping stale holders and polling live ones until
 * `timeoutMs`. Throws a ClientError (→ 400) when the deadline passes with the
 * lock still legitimately held, so a wedged writer surfaces as a curated message
 * instead of a 500. Returns whether the lock is actually held: `false` only when
 * `fallbackToInProcess` is set and the lock file could not be created at all
 * (permission-family error), in which case the caller runs unshared.
 *
 * @param {string} lockFile
 * @param {{ timeoutMs: number, pollMs: number, staleMs: number, busyMessage?: string, fallbackToInProcess?: boolean }} options
 * @returns {Promise<boolean>}
 */
async function acquire(lockFile, { timeoutMs, pollMs, staleMs, busyMessage, fallbackToInProcess = false }) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            const handle = await open(lockFile, "wx");
            try {
                await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
            } finally {
                await handle.close();
            }
            return true;
        } catch (error) {
            if (error?.code !== "EEXIST") {
                if (fallbackToInProcess && UNAVAILABLE_CODES.has(error?.code)) {
                    if (!warnedLockFiles.has(lockFile)) {
                        warnedLockFiles.add(lockFile);
                        console.warn(`[model-router] lock file ${lockFile} unavailable (${error.code}); continuing with the in-process mutex only.`);
                    }
                    return false;
                }
                throw error;
            }
            // Somebody holds the lock — or the path is occupied by something that
            // is not a regular file (a directory never releases), which no writer
            // will ever unlink: waiting on it is pointless (issue #837). With the
            // fallback allowed, degrade; in the legacy default path, fail fast
            // with the curated busy error instead of polling until the deadline.
            let entry;
            try {
                entry = await stat(lockFile);
            } catch {
                continue; /* vanished meanwhile: retry the exclusive create */
            }
            if (!entry.isFile()) {
                if (fallbackToInProcess) {
                    if (!warnedLockFiles.has(lockFile)) {
                        warnedLockFiles.add(lockFile);
                        console.warn(`[model-router] lock file ${lockFile} unavailable (occupied by a non-file); continuing with the in-process mutex only.`);
                    }
                    return false;
                }
                throw new ClientError(
                    busyMessage ?? "Otra escritura de routing.json está en curso; espera un momento y vuelve a intentarlo.",
                    "routing-locked"
                );
            }
            // Reap the lock when its owner is provably gone, otherwise wait for
            // the deadline.
            if (await lockIsStale(lockFile, staleMs)) {
                await unlink(lockFile).catch(() => {});
                continue;
            }
            if (Date.now() >= deadline) {
                throw new ClientError(
                    busyMessage ?? "Otra escritura de routing.json está en curso; espera un momento y vuelve a intentarlo.",
                    "routing-locked"
                );
            }
            await sleep(pollMs);
        }
    }
}

/**
 * Releases the lock, but only when it still names this process: if the TTL
 * backstop reaped our (over-long) hold and another writer already took it, that
 * new holder's lock must survive.
 *
 * @param {string} lockFile
 * @returns {Promise<void>}
 */
async function release(lockFile) {
    let raw;
    try {
        raw = await readFile(lockFile, "utf8");
    } catch {
        return; /* already gone */
    }
    let owner = null;
    try {
        owner = JSON.parse(raw).pid;
    } catch {
        /* unreadable/partial: cannot attribute ownership */
    }
    // Only unlink when the lock positively names this process (issue #540). A
    // lock we cannot parse is NOT ours to delete: a concurrent writer may have
    // just re-granted it after a TTL reap, and unlinking here would destroy the
    // new holder's lock (TOCTOU). The stale reaper (dead-PID probe / TTL) cleans
    // it up instead — worst case one extra serialised write, never a wedge.
    if (owner === process.pid) await unlink(lockFile).catch(() => {});
}

/**
 * Serialises `task` across processes: the routing.json mutation runs only while
 * this process holds the lock file, so two canvas instances sharing the artifacts
 * directory can no longer interleave their read-then-write windows (issue #523,
 * closing the cross-process half of the #182 limitation for routing.json). It also
 * serialises concurrent requests WITHIN one process: a second request in the same
 * process sees its own PID alive on the lock (not stale), so it waits rather than
 * bypassing — no re-entrancy bypass, because nothing nests this lock and a bypass
 * would let two same-process writers clobber each other.
 *
 * @param {() => any} task
 * @param {{ lockFile?: string, timeoutMs?: number, pollMs?: number, staleMs?: number, busyMessage?: string, fallbackToInProcess?: boolean }} [options]
 * @returns {Promise<any>} resolves/rejects with `task`'s outcome.
 */
export async function withRoutingLock(task, options = {}) {
    const lockFile = options.lockFile ?? ROUTING_LOCK_FILE;
    const timeoutMs = options.timeoutMs ?? ACQUIRE_TIMEOUT_MS;
    const pollMs = options.pollMs ?? POLL_MS;
    const staleMs = options.staleMs ?? STALE_MS;
    const held = await acquire(lockFile, {
        timeoutMs,
        pollMs,
        staleMs,
        busyMessage: options.busyMessage,
        fallbackToInProcess: options.fallbackToInProcess ?? false,
    });
    if (!held) {
        // Lock file environmentally unavailable and the caller opted into the
        // graceful fallback (issue #823): run unshared, nothing to release.
        return await task();
    }
    try {
        return await task();
    } finally {
        await release(lockFile);
    }
}

// Shared resilience helpers for the test suites (issue #143).
//
// The suites used to end with an unguarded `rm(home, ...)` and a bare
// `server.close()` in their after() hooks. On Windows a temp directory can still
// be held open when the hook runs (the just-closed server, an antivirus scan),
// and `rm` then throws EBUSY/EPERM: a red test that has nothing to do with the
// product. Every helper here is best-effort — it retries briefly, warns, and lets
// the run report the assertions that actually matter.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Upper bound for server.close(); a hung connection must not hang the suite. */
const CLOSE_TIMEOUT_MS = 3000;

/**
 * Close a loopback server entry ({ server }) without ever throwing. The close
 * callback wins when the sockets drain; otherwise an unref'd timer releases the
 * hook so process exit is not blocked either.
 */
export async function closeServer(entry) {
    const server = entry?.server;
    if (!server) return;
    try {
        server.closeAllConnections?.();
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
            timer.unref?.();
            server.close(() => {
                clearTimeout(timer);
                resolve();
            });
        });
    } catch (error) {
        console.warn(`test teardown: server did not close cleanly: ${error?.stack ?? error}`);
    }
}

/**
 * Remove a throwaway directory, retrying on the transient locks Windows leaves
 * behind. Returns false (and warns) instead of throwing when the directory
 * survives, so cleanup failures never turn a green suite red.
 */
export async function removeTempDir(dir, { attempts = 5, delayMs = 120 } = {}) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            await rm(dir, { recursive: true, force: true });
            return true;
        } catch (error) {
            if (attempt >= attempts) {
                console.warn(
                    `test teardown: ${dir} survived ${attempts} removal attempt(s) ` +
                        `(${error?.code ?? error?.message ?? error}); leaving it behind. ` +
                        "It is outside the repository and safe to delete manually."
                );
                return false;
            }
            await sleep(delayMs * attempt);
        }
    }
}

/**
 * Retry a function that performs real fs operations, on the transient Windows
 * lock codes (EPERM/EBUSY/EACCES) that an antivirus scan or the search indexer
 * can leave behind on a just-written file.  Returns the first successful
 * result; rethrows immediately on any non-transient errno (e.g. ENOSPC/EIO/
 * ENOENT) and on exhaustion.
 *
 * IMPORTANT: wrap ONLY happy-path real-fs operations.  Never wrap a call that
 * arms or expects an injected fault (`injectFsFailure` + `assert.rejects`): the
 * seam is one-shot, so retrying an injected EACCES/EPERM would let the write
 * succeed after the errno already fired and break the rejection assertion.
 *
 * Port of the EBUSY/EPERM retry pattern already used by
 * `removeTempDir` and `atomic-write.test.mjs` (issue #143 / issue #634).
 *
 * @param {() => Promise<any>} fn  – happy-path real-fs operation (seed, readFile, saveRouting, saveRouter, etc.)
 * @param {object} [opts]
 * @param {number} [opts.attempts]
 * @param {number} [opts.delayMs]
 * @returns {Promise<any>} resolves with the first successful result of `fn`
 */
export async function retryTransientFs(fn, { attempts = 5, delayMs = 120 } = {}) {
    const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES"]);
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await fn();
        } catch (error) {
            if (error?.code && !TRANSIENT.has(error.code)) {
                throw error; // non-transient: rethrow immediately (preserves injected errno)
            }
            if (attempt >= attempts) {
                throw error; // exhausted: let the test see the final failure
            }
            await sleep(delayMs * attempt);
        }
    }
}

// A Windows path looks like "C:\x" or "C:/x", but the naive /[A-Za-z]:[\\/]/
// matches any "word:" followed by a slash: the "p:/" of "https://…", a data: URI,
// or "time:/" inside a curated message. The lookbehind keeps the drive letter
// standalone, so the guard fires on paths rather than on prose.
export const DRIVE_PATH_LEAK = /(?<![A-Za-z0-9_.-])[A-Za-z]:[\\/]/;

/**
 * Environment-independent replacement for that regex check. The anchored shape
 * catches a drive-prefixed path on Windows; the repo's own directories plus the
 * optional knownPaths (the throwaway COPILOT_HOME) also catch the absolute paths
 * this run actually owns, on Linux and macOS too — which is what a real leak would
 * carry. UNC shares ("\\\\host\\share") are out of scope, like the original guard:
 * user router text may legitimately contain backslashes.
 */
const thisDir = fileURLToPath(new URL(".", import.meta.url));
const ROOT_PATHS = [dirname(dirname(thisDir)), dirname(thisDir)];

export function assertNoPathLeak(text, label, knownPaths = []) {
    for (const path of [...ROOT_PATHS, ...knownPaths]) {
        if (path) assert.ok(!text.includes(path), `${label}: leaked the absolute path ${path}`);
    }
    assert.doesNotMatch(text, DRIVE_PATH_LEAK, `${label}: leaked a filesystem path`);
}

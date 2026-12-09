// Issue #859: bounded retry wrapper for known-flaky e2e flows on Windows.
//
// Windows CI has repeatedly hit transient EPERM/EBUSY on temp-file operations
// (antivirus scans, search indexer locks on the throwaway COPILOT_HOME), which
// forced manual `gh run rerun` and blurred real regressions behind flakes.
// This wrapper gives each flow a second chance ONLY on that narrow signature:
//
//   - the error carries one of the transient codes (EPERM/EBUSY), AND
//   - the error references one of the run's temp paths (message/path/syscall).
//
// Anything else — assertion failures, ENOENT/ENOSPC/EACCES, errors on paths
// outside the temp dirs — is rethrown immediately, so a real regression can
// never be silently masked. The attempt count is logged on every retry and on
// exhaustion, keeping persistent failures visible. Bounded at MAX_ATTEMPTS
// (2 total attempts by default), mirroring the retryTransientFs / removeTempDir
// pattern from issue #143 (model-router/test/suite-helpers.mjs).
//
// NOTE: this is NOT the #634 seam retry — injected-failure tests arm
// one-shot fs faults and must never be wrapped here.

export const MAX_ATTEMPTS = 2;
export const TRANSIENT_CODES = new Set(["EPERM", "EBUSY"]);

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * True when the error matches the known-flaky signature: a transient Windows
 * lock code (EPERM/EBUSY) raised on one of the given temp paths. With an empty
 * tempPaths list the code alone decides (used when the caller has no temp dirs).
 * Assertion errors never match, even if they somehow carry a transient code.
 */
export function isKnownFlaky(error, tempPaths = []) {
    if (!error || error.name === "AssertionError") return false;
    if (!TRANSIENT_CODES.has(error.code)) return false;
    if (tempPaths.length === 0) return true;
    const text = `${error.message ?? ""} ${error.path ?? ""} ${error.syscall ?? ""}`;
    return tempPaths.some((p) => p && text.includes(p));
}

/**
 * Run `fn` (one e2e flow) with a bounded retry on the known-flaky signature.
 * Resolves with the first successful result; rethrows the last error when the
 * signature never matches or the attempts are exhausted. Every retry (and the
 * exhaustion itself) logs the attempt count so a persistent failure stays
 * visible in the CI output.
 *
 * @param {string} name  flow label used in the log lines (e.g. "persistence")
 * @param {() => Promise<any>} fn
 * @param {object} [opts]
 * @param {number} [opts.attempts]  total attempts (default MAX_ATTEMPTS = 2)
 * @param {number} [opts.delayMs]   backoff base, multiplied by attempt number
 * @param {string[]} [opts.tempPaths]  temp dirs the error must reference
 * @param {(line: string) => void} [opts.log]  log sink (default console.log)
 * @returns {Promise<any>}
 */
export async function withFlakyRetry(name, fn, { attempts = MAX_ATTEMPTS, delayMs = 250, tempPaths = [], log = console.log } = {}) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await fn();
        } catch (error) {
            const flaky = isKnownFlaky(error, tempPaths);
            if (!flaky || attempt >= attempts) {
                if (flaky) {
                    log(
                        `e2e: flow "${name}" still failing after ${attempt}/${attempts} attempt(s) ` +
                            `(transient ${error.code}): ${error.message ?? error}`
                    );
                }
                throw error;
            }
            log(
                `e2e: flow "${name}" hit transient ${error.code} on a temp path ` +
                    `(attempt ${attempt}/${attempts}) — retrying`
            );
            await sleep(delayMs * attempt);
        }
    }
}

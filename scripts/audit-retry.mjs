#!/usr/bin/env node
// npm audit retry loop, extracted from the inline bash block in
// .github/workflows/test.yml (issue #566, follow-up of #556).
//
// Behavior preserved from #556:
//   - up to 3 attempts of `npm run audit` with a 10s back-off between them;
//   - a genuine vulnerability report (output contains "vulnerabilities")
//     fails immediately WITHOUT retrying;
//   - the failing attempt's exit code is propagated to the process.
//
// The retry delay is injectable (`sleep` option, default real setTimeout of
// DEFAULT_RETRY_DELAY_MS) so unit tests never sleep for real.

import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_DELAY_MS = 10_000;

/** True when the audit output reports a genuine finding (case-insensitive, #556). */
export function isVulnerabilityOutput(output) {
  return /vulnerabilities/i.test(output ?? '');
}

/**
 * Runs the audit retry loop.
 *
 * @param {object} options
 * @param {() => Promise<{ exitCode: number, output: string }>} options.runAttempt
 *   Runs one audit attempt and resolves with its exit code and combined output.
 * @param {(ms: number) => Promise<void>} [options.sleep]
 *   Injectable back-off delay (default: real setTimeout). Tests pass a stub.
 * @param {number} [options.maxAttempts]
 *   Total attempts before giving up (default: 3).
 * @returns {Promise<{ exitCode: number, attempts: number, output: string, reason: 'passed' | 'vulnerabilities' | 'exhausted' }>}
 *   `exitCode` is 0 on success, otherwise the failing attempt's exit code.
 */
export async function runAuditRetry({ runAttempt, sleep, maxAttempts = DEFAULT_MAX_ATTEMPTS }) {
  const delay = sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const { exitCode, output } = await runAttempt();
    if (exitCode === 0) {
      return { exitCode: 0, attempts: attempt, output, reason: 'passed' };
    }
    if (isVulnerabilityOutput(output)) {
      // Real finding: failing immediately is the #556 contract.
      return { exitCode, attempts: attempt, output, reason: 'vulnerabilities' };
    }
    if (attempt === maxAttempts) {
      return { exitCode, attempts: attempt, output, reason: 'exhausted' };
    }
    await delay(DEFAULT_RETRY_DELAY_MS);
  }
  // Unreachable: the loop always returns on the last attempt.
  throw new Error('runAuditRetry: loop exited without a result');
}

/** Runs `npm run audit`, capturing stdout+stderr merged (like `2>&1` in bash). */
function runNpmAudit() {
  // execSync always goes through a shell, so `npm` (npm.cmd on Windows)
  // resolves on every platform without the DEP0190 warning that
  // spawn({ shell: true }) triggers on Node >= 20 (issue #566).
  const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 };
  try {
    const output = execSync('npm run audit', options);
    console.log(output);
    return Promise.resolve({ exitCode: 0, output });
  } catch (err) {
    const output = `${err.stdout ?? ''}${err.stderr ?? ''}`;
    console.log(output);
    const exitCode = typeof err.status === 'number' ? err.status : 1;
    return Promise.resolve({ exitCode, output });
  }
}

async function main() {
  let attemptNo = 0;
  const result = await runAuditRetry({
    runAttempt: async () => {
      // Per-attempt banner like the inline bash block did; the child output
      // itself is streamed by runNpmAudit.
      attemptNo += 1;
      console.log(`=== Attempt ${attemptNo}/${DEFAULT_MAX_ATTEMPTS}: npm run audit ===`);
      return runNpmAudit();
    },
  });
  if (result.exitCode === 0) {
    console.log(`npm audit passed on attempt ${result.attempts}.`);
    return;
  }
  if (result.reason === 'vulnerabilities') {
    console.error('Real vulnerabilities detected - failing immediately.');
  } else {
    console.error(`npm audit failed on attempt ${result.attempts} - giving up.`);
  }
  process.exitCode = result.exitCode;
}

const invokedAsCli =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsCli) {
  main();
}

// Unit tests for scripts/audit-retry.mjs (issue #566): the npm audit retry
// loop extracted from .github/workflows/test.yml. The retry delay is injected,
// so these tests never sleep for real.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  runAuditRetry,
  isVulnerabilityOutput,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
} from '../../scripts/audit-retry.mjs';

/** Sequential stub runAttempt over a queue of {exitCode, output} results. */
function queueRunAttempt(results) {
  const calls = [];
  return {
    calls,
    runAttempt: async () => {
      calls.push(Date.now());
      const next = results.shift();
      assert.ok(next, 'runAttempt called more times than queued results');
      return next;
    },
  };
}

/** sleep stub that records the delay it was asked for, never sleeping. */
function makeSleepStub() {
  const delays = [];
  return {
    delays,
    sleep: async (ms) => {
      delays.push(ms);
    },
  };
}

test('defaults match the #556 contract: 3 attempts, 10s back-off', () => {
  assert.equal(DEFAULT_MAX_ATTEMPTS, 3);
  assert.equal(DEFAULT_RETRY_DELAY_MS, 10_000);
});

test('isVulnerabilityOutput matches case-insensitively, tolerates null', () => {
  assert.equal(isVulnerabilityOutput('12 vulnerabilities found'), true);
  assert.equal(isVulnerabilityOutput('Vulnerabilities: high'), true);
  assert.equal(isVulnerabilityOutput('npm ERR! network timeout'), false);
  assert.equal(isVulnerabilityOutput(''), false);
  assert.equal(isVulnerabilityOutput(null), false);
});

test('(a) attempt 1 fails with a network error, attempt 2 succeeds -> pass', async () => {
  const { delays, sleep } = makeSleepStub();
  const { runAttempt } = queueRunAttempt([
    { exitCode: 1, output: 'npm ERR! code EAI_AGAIN network timeout' },
    { exitCode: 0, output: 'found 0 vulnerabilities' },
  ]);

  const result = await runAuditRetry({ runAttempt, sleep });

  assert.equal(result.exitCode, 0);
  assert.equal(result.attempts, 2);
  assert.equal(result.reason, 'passed');
  // Exactly one back-off, at the default 10s delay.
  assert.deepEqual(delays, [DEFAULT_RETRY_DELAY_MS]);
});

test('(b) attempt 1 reports vulnerabilities -> fails immediately without retry', async () => {
  const { delays, sleep } = makeSleepStub();
  const { runAttempt } = queueRunAttempt([
    { exitCode: 1, output: '=== npm audit report ===\n3 high vulnerabilities' },
  ]);

  const result = await runAuditRetry({ runAttempt, sleep });

  assert.equal(result.exitCode, 1);
  assert.equal(result.attempts, 1);
  assert.equal(result.reason, 'vulnerabilities');
  // No retry at all: the sleep stub was never called.
  assert.deepEqual(delays, []);
});

test('(c) all 3 attempts fail -> fails with the last attempt exit code', async () => {
  const { delays, sleep } = makeSleepStub();
  const { runAttempt } = queueRunAttempt([
    { exitCode: 1, output: 'npm ERR! network timeout' },
    { exitCode: 7, output: 'npm ERR! 503 Service Unavailable' },
    { exitCode: 42, output: 'npm ERR! socket hang up' },
  ]);

  const result = await runAuditRetry({ runAttempt, sleep });

  assert.equal(result.exitCode, 42);
  assert.equal(result.attempts, DEFAULT_MAX_ATTEMPTS);
  assert.equal(result.reason, 'exhausted');
  // Back-off between attempts only: maxAttempts - 1 sleeps.
  assert.deepEqual(delays, [DEFAULT_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS]);
});

test('vulnerabilities on the last attempt still report the reason as vulnerabilities', async () => {
  const { sleep } = makeSleepStub();
  const { runAttempt } = queueRunAttempt([
    { exitCode: 1, output: 'network timeout' },
    { exitCode: 2, output: 'network reset' },
    { exitCode: 3, output: '2 vulnerabilities found' },
  ]);

  const result = await runAuditRetry({ runAttempt, sleep });

  assert.equal(result.exitCode, 3);
  assert.equal(result.attempts, 3);
  assert.equal(result.reason, 'vulnerabilities');
});

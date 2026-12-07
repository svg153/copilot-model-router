// Tests for scripts/run-tests-isolated.mjs (issue #618): the isolated
// per-file test runner from issue #519.
//
// Seam: the runner spawns `node --test <file>` per discovered file with
// NODE_ENV=test and piped stdio, so tiny dummy `*.test.mjs` fixtures are
// enough to observe discovery, exit-code handling, --fail-fast and the
// summary — without ever running the real suite. For the default-directory
// path the runner is copied into <tmp>/scripts/ so its repoRoot (`..` of the
// script) is the temp dir, the same trick the smoke.mjs tests use.
//
// Deterministic: real child processes, temp dirs only, no network, no sleeps.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  cpSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RUNNER = join(REPO_ROOT, 'scripts', 'run-tests-isolated.mjs');

const PASS_FIXTURE = [
  "import test from 'node:test';",
  "test('ok', () => {});",
  '',
].join('\n');

const FAIL_FIXTURE = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "test('nope', () => assert.equal(1, 2));",
  '',
].join('\n');

const ENV_FIXTURE = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "test('NODE_ENV is test', () => assert.equal(process.env.NODE_ENV, 'test'));",
  '',
].join('\n');

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'issue-618-'));
}

// `node --test` sets NODE_TEST_CONTEXT on its child processes; that leaks into
// the runner's grandchildren and makes the inner `node --test` report success
// even when assertions fail (exit-code suppression in child context). Scrub it
// so the fixtures behave the same whether or not this suite itself runs under
// `node --test` (which `npm test` always does).
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  return env;
}

function runRunner(args, { cwd = REPO_ROOT, env } = {}) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    encoding: 'utf8',
    cwd,
    env: env ?? cleanEnv(),
    timeout: 60_000,
  });
}

// ── Explicit file paths ─────────────────────────────────────────────────────

test('runs an explicit passing test file and exits 0', () => {
  const dir = makeTmpDir();
  try {
    const good = join(dir, 'pass.test.mjs');
    writeFileSync(good, PASS_FIXTURE);
    const res = runRunner([good]);
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.match(res.stdout, /Running 1 test file\(s\)/);
    assert.match(res.stdout, /passed:\s+1/);
    assert.match(res.stdout, /All test files passed in isolation\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('propagates a failing test file: exit 1, FAIL line, summary, failing section', () => {
  const dir = makeTmpDir();
  try {
    const bad = join(dir, 'fail.test.mjs');
    writeFileSync(bad, FAIL_FIXTURE);
    const res = runRunner([bad]);
    // The runner collapses any child failure into exit 1 (its own contract),
    // even if the child exited with another code.
    assert.equal(res.status, 1);
    assert.match(res.stdout, /FAIL/);
    assert.match(res.stdout, /failed:\s+1/);
    assert.match(res.stdout, /Failing files:/);
    assert.match(res.stdout, /--- end .*fail\.test\.mjs ---/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Directory discovery ─────────────────────────────────────────────────────

test('discovers *.test.mjs recursively and ignores non-test files', () => {
  const dir = makeTmpDir();
  try {
    writeFileSync(join(dir, 'a-pass.test.mjs'), PASS_FIXTURE);
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b-fail.test.mjs'), FAIL_FIXTURE);
    // Distractors that must never be picked up.
    writeFileSync(join(dir, 'helper.mjs'), 'export const x = 1;\n');
    writeFileSync(join(dir, 'notes.txt'), 'not a test\n');

    const res = runRunner([dir]);
    assert.equal(res.status, 1); // b-fail fails, so the run fails
    assert.match(res.stdout, /Running 2 test file\(s\)/);
    assert.match(res.stdout, /passed:\s+1/);
    assert.match(res.stdout, /failed:\s+1/);
    assert.doesNotMatch(res.stdout, /helper\.mjs/);
    assert.doesNotMatch(res.stdout, /notes\.txt/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── --fail-fast ─────────────────────────────────────────────────────────────

test('runs every file by default even after a failure', () => {
  const dir = makeTmpDir();
  try {
    writeFileSync(join(dir, 'a-fail.test.mjs'), FAIL_FIXTURE);
    writeFileSync(join(dir, 'b-pass.test.mjs'), PASS_FIXTURE);
    const res = runRunner([dir]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /files run:\s+2\/2/);
    assert.match(res.stdout, /b-pass\.test\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--fail-fast stops at the first failure', () => {
  const dir = makeTmpDir();
  try {
    // Sorted discovery puts a-fail first.
    writeFileSync(join(dir, 'a-fail.test.mjs'), FAIL_FIXTURE);
    writeFileSync(join(dir, 'b-pass.test.mjs'), PASS_FIXTURE);
    const res = runRunner(['--fail-fast', dir]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /files run:\s+1\/2/);
    assert.doesNotMatch(res.stdout, /b-pass\.test\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Environment injection ───────────────────────────────────────────────────

test('injects NODE_ENV=test into every child even when the parent says production', () => {
  const dir = makeTmpDir();
  try {
    const envCheck = join(dir, 'env.test.mjs');
    writeFileSync(envCheck, ENV_FIXTURE);
    const res = runRunner([envCheck], {
      env: cleanEnv({ NODE_ENV: 'production' }),
    });
    // The fixture only passes if the child saw NODE_ENV=test.
    assert.equal(res.status, 0, `stdout: ${res.stdout}\nstderr: ${res.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Default directory and empty-suite guard ─────────────────────────────────

function runRunnerFromCopy(tmpDir, args = [], env) {
  // Copy the real script into <tmp>/scripts/ so its repoRoot (`..`) is the
  // temp dir; the default model-router/test/ then resolves inside the fixture.
  mkdirSync(join(tmpDir, 'scripts'));
  cpSync(RUNNER, join(tmpDir, 'scripts', 'run-tests-isolated.mjs'));
  return spawnSync(
    process.execPath,
    [join(tmpDir, 'scripts', 'run-tests-isolated.mjs'), ...args],
    { encoding: 'utf8', cwd: tmpDir, env: env ?? cleanEnv(), timeout: 60_000 },
  );
}

test('defaults to model-router/test/ when no paths are given', () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'model-router', 'test'), { recursive: true });
    writeFileSync(join(dir, 'model-router', 'test', 'top.test.mjs'), PASS_FIXTURE);
    mkdirSync(join(dir, 'model-router', 'test', 'nested'));
    writeFileSync(join(dir, 'model-router', 'test', 'nested', 'deep.test.mjs'), FAIL_FIXTURE);
    writeFileSync(join(dir, 'model-router', 'test', 'helper.mjs'), 'export const x = 1;\n');

    const res = runRunnerFromCopy(dir);
    assert.equal(res.status, 1); // deep.test.mjs fails
    assert.match(res.stdout, /Running 2 test file\(s\)/);
    assert.match(res.stdout, /passed:\s+1/);
    assert.match(res.stdout, /failed:\s+1/);
    assert.doesNotMatch(res.stdout, /helper\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exits 1 with "No test files found." when the target has no test files', () => {
  const dir = makeTmpDir();
  try {
    writeFileSync(join(dir, 'only-helper.mjs'), 'export const x = 1;\n');
    const res = runRunner([dir]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /No test files found\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


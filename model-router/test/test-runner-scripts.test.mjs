// Tests for scripts/run-tests.mjs NODE_ENV=test injection and for the
// scripts/smoke.mjs syntax gate (issue #606).
//
// Seam for run-tests.mjs: the script sets `process.env.NODE_ENV = "test"` at
// module top (before any spawn) and spawns `process.execPath` with
// `env: process.env` + `stdio: "inherit"`, so a dummy child script that
// prints its own env/argv is enough to observe what the injection produced.
// No refactor needed. smoke.mjs computes its scan root as `..` of its own
// location, so tests copy it into a temp dir together with fixture files —
// that exercises the real script without touching the repo.
//
// Deterministic: real child processes, piped stdio, temp dirs only. No
// network, no sleeps.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  cpSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const RUN_TESTS = join(REPO_ROOT, 'scripts', 'run-tests.mjs');
const SMOKE = join(REPO_ROOT, 'scripts', 'smoke.mjs');

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'issue-606-'));
}

// ── run-tests.mjs: NODE_ENV=test injection ─────────────────────────────────

test('run-tests.mjs injects NODE_ENV=test even when the parent sets NODE_ENV=production', () => {
  const dir = makeTmpDir();
  try {
    const child = join(dir, 'report-env.mjs');
    writeFileSync(child, 'console.log(process.env.NODE_ENV);\n');
    const res = spawnSync(process.execPath, [RUN_TESTS, child], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: 'production' },
    });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    // Without injection the child would echo "production".
    assert.equal(res.stdout.trim(), 'test');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-tests.mjs passes the rest of the environment through to the child', () => {
  const dir = makeTmpDir();
  try {
    const child = join(dir, 'report-marker.mjs');
    writeFileSync(child, 'console.log(process.env.COPILOT_606_MARKER ?? "missing");\n');
    const res = spawnSync(process.execPath, [RUN_TESTS, child], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: 'production', COPILOT_606_MARKER: 'hello' },
    });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'hello');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-tests.mjs forwards positional args to the child script', () => {
  const dir = makeTmpDir();
  try {
    const child = join(dir, 'report-args.mjs');
    writeFileSync(child, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
    const res = spawnSync(process.execPath, [RUN_TESTS, child, 'alpha', 'beta'], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout), ['alpha', 'beta']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-tests.mjs propagates the child exit code (7) and success (0)', () => {
  const dir = makeTmpDir();
  try {
    const failing = join(dir, 'exit-7.mjs');
    writeFileSync(failing, 'process.exit(7);\n');
    const failingRes = spawnSync(process.execPath, [RUN_TESTS, failing], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.equal(failingRes.status, 7);

    const ok = join(dir, 'exit-0.mjs');
    writeFileSync(ok, 'process.exit(0);\n');
    const okRes = spawnSync(process.execPath, [RUN_TESTS, ok], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.equal(okRes.status, 0, `stderr: ${okRes.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-tests.mjs exits non-zero when the child fails to parse', () => {
  const dir = makeTmpDir();
  try {
    const broken = join(dir, 'broken.mjs');
    writeFileSync(broken, 'const x = ;\n');
    const res = spawnSync(process.execPath, [RUN_TESTS, broken], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
    });
    assert.notEqual(res.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Issue #812: when the OS kills the test process (OOM/SIGSEGV/...), the
// exit event carries no exit code — only a signal. The runner must not
// mask that as success. Deterministic: the child publishes its own pid and
// waits; this test kills it externally, so the runner observes a real
// signal death (exit event: code=null, signal=SIGTERM).
//
// Windows caveat: an external kill of a non-child process goes through
// TerminateProcess, so libuv reports an exit code (1) instead of a signal —
// only the direct parent's child.kill() produces signal observation there.
// The signal path is therefore verified on the ubuntu CI legs; on Windows
// the test skips rather than asserting a behavior the OS cannot produce.
test('run-tests.mjs exits 1 and reports the signal when the child is killed by a signal', {
  skip: process.platform === 'win32'
    && 'Windows cannot deliver signal-based child death from an external kill; covered by the ubuntu CI legs.',
}, async () => {
  const dir = makeTmpDir();
  const pidFile = join(dir, 'child.pid');
  try {
    const longLived = join(dir, 'long-lived.mjs');
    writeFileSync(longLived, [
      `import { writeFileSync } from 'node:fs';`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `setTimeout(() => {}, 60000);`,
    ].join('\n'));

    const runner = spawn(process.execPath, [RUN_TESTS, longLived], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    runner.stderr.setEncoding('utf8');
    runner.stderr.on('data', (chunk) => { stderr += chunk; });
    let runnerExited = false;
    runner.on('exit', () => { runnerExited = true; });

    try {
      // Wait for the child to publish its pid (bounded; no fixed sleep).
      let pid = null;
      const deadline = Date.now() + 15000;
      while (pid === null && Date.now() < deadline) {
        await new Promise((r) => { setTimeout(r, 50); });
        try {
          const raw = readFileSync(pidFile, 'utf8').trim();
          if (raw) pid = Number(raw);
        } catch { /* child not ready yet */ }
      }
      assert.ok(pid, 'child never published its pid');

      // Kill the grandchild (the real node --test stand-in) by signal.
      process.kill(pid, 'SIGTERM');

      const [status] = await Promise.all([
        new Promise((resolveExit) => { runner.once('exit', (code) => resolveExit(code)); }),
        // stderr 'end' fires when the runner closes the pipe on exit; waiting
        // for it guarantees the signal message has been captured.
        new Promise((resolve) => { runner.stderr.once('end', resolve); }),
      ]);
      assert.equal(status, 1, `runner exited ${status}; stderr: ${stderr}`);
      assert.match(stderr, /signal SIGTERM/);
    } finally {
      if (!runnerExited) runner.kill();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── smoke.mjs: syntax gate ─────────────────────────────────────────────────
// smoke.mjs accepts no flags (--help/filters are not part of its surface);
// the gate contract is: exit 0 when every .mjs parses, exit 1 + FAIL report
// when any .mjs fails `node --check`, skipping node_modules/.git.

function runSmokeIn(tmpDir) {
  // Copy the real script into <tmp>/scripts/ so its scan root (`..`) is the
  // temp dir and the fixtures are what gets checked.
  mkdirSync(join(tmpDir, 'scripts'));
  cpSync(SMOKE, join(tmpDir, 'scripts', 'smoke.mjs'));
  return spawnSync(process.execPath, [join(tmpDir, 'scripts', 'smoke.mjs')], {
    encoding: 'utf8',
    cwd: tmpDir,
  });
}

test('smoke.mjs exits 0 when every .mjs file parses', () => {
  const dir = makeTmpDir();
  try {
    writeFileSync(join(dir, 'good.mjs'), 'export const a = 1;\n');
    const res = runSmokeIn(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.match(res.stdout, /ok\s+good\.mjs/);
    // good.mjs + the copied smoke.mjs itself are the two scanned files.
    assert.match(res.stdout, /smoke: 2\/2 \.mjs pass/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('smoke.mjs exits 1 and reports FAIL on invalid syntax', () => {
  const dir = makeTmpDir();
  try {
    writeFileSync(join(dir, 'bad.mjs'), 'const broken = ;\n');
    const res = runSmokeIn(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /FAIL bad\.mjs/);
    assert.match(res.stdout, /smoke: 1\/2 \.mjs pass/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('smoke.mjs skips invalid files under node_modules', () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'broken.mjs'), 'const x = ;\n');
    writeFileSync(join(dir, 'good.mjs'), 'export const a = 1;\n');
    const res = runSmokeIn(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.doesNotMatch(res.stdout, /broken\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('smoke.mjs ignores non-.mjs files with broken syntax', () => {
  const dir = makeTmpDir();
  try {
    writeFileSync(join(dir, 'legacy.js'), 'const broken = ;\n');
    writeFileSync(join(dir, 'good.mjs'), 'export const a = 1;\n');
    const res = runSmokeIn(dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.doesNotMatch(res.stdout, /legacy\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

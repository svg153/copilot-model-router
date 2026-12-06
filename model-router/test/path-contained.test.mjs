// Unit tests for the shared path-containment helper (issues #372, #373).
// Covers the robust `relative`-based semantics migrated from build-data.mjs,
// including the Windows case-insensitivity scenario, out-of-repo rejection,
// and symlink hardening (issue #373).

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import {
  isWithinDir,
  isWithinRepo,
  resolveContained,
} from '../../scripts/lib/path-contained.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const IS_WIN = process.platform === 'win32';

test('isWithinDir accepts paths inside the base (and the base itself)', () => {
  assert.equal(isWithinDir(REPO_ROOT, join(REPO_ROOT, 'docs', 'a.md')), true);
  assert.equal(isWithinDir(REPO_ROOT, REPO_ROOT), true);
});

test('isWithinDir rejects traversal that escapes the base', () => {
  assert.equal(isWithinDir(join(REPO_ROOT, 'docs'), join(REPO_ROOT, '..', 'secret')), false);
  assert.equal(
    isWithinDir(join(REPO_ROOT, 'docs'), resolve(join(REPO_ROOT, 'docs', '..', '..', 'etc', 'passwd'))),
    false,
  );
});

test('isWithinDir allows a sibling entry literally named "..cache"', () => {
  // A bare startsWith("..") would wrongly treat this as an escape.
  assert.equal(isWithinDir(REPO_ROOT, join(REPO_ROOT, '..cache')), true);
});

test('isWithinRepo mirrors isWithinDir (resolved, root) argument order', () => {
  assert.equal(isWithinRepo(join(REPO_ROOT, 'docs', 'a.md'), REPO_ROOT), true);
  assert.equal(isWithinRepo(resolve(join(REPO_ROOT, '..', 'secret')), REPO_ROOT), false);
});

test('isWithinDir is case-insensitive on win32 (C:\\Foo vs c:\\foo)', () => {
  if (IS_WIN) {
    assert.equal(isWithinDir('C:\\Foo', 'c:\\foo\\bar'), true, 'win32 must fold casing');
    assert.equal(isWithinDir('C:\\Foo', 'C:\\FOO\\BAR\\x'), true);
    // Casing must not weaken the escape check.
    assert.equal(isWithinDir('C:\\Foo', 'c:\\foo-evil\\bar'), false);
  } else {
    // POSIX is case-sensitive: a different-case sibling is NOT contained.
    assert.equal(isWithinDir('/Foo', '/foo/bar'), false);
  }
});

test('isWithinDir rejects a path on a different drive/root', () => {
  if (IS_WIN) {
    assert.equal(isWithinDir('C:\\repo', 'D:\\other\\x'), false);
  } else {
    assert.equal(isWithinDir('/repo', '/other/x'), false);
  }
});

test('resolveContained returns an absolute path inside the base and throws outside it', () => {
  const abs = resolveContained(join('model-router', 'data', 'x.json'), REPO_ROOT, 'out');
  assert.equal(isWithinDir(REPO_ROOT, abs), true);
  assert.throws(
    () => resolveContained(join('..', 'escape.json'), REPO_ROOT, 'out'),
    /escapes its expected directory/,
  );
});

// ---------------------------------------------------------------------------
// Symlink hardening tests (issue #373)
// ---------------------------------------------------------------------------

test('symlink pointing outside the repo is rejected by isWithinDir', { skip: IS_WIN }, () => {
  // On Windows, symlink creation may require elevated privileges or developer
  // mode. We skip on Windows to avoid false failures in CI.
  const tmpDir = mkdtempSync(join(tmpdir(), 'path-contained-symlink-'));
  try {
    const repoDir = join(tmpDir, 'repo');
    const outsideDir = join(tmpDir, 'outside');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Create a symlink inside repoDir that points to outsideDir.
    const symlinkPath = join(repoDir, 'evil-link');
    symlinkSync(outsideDir, symlinkPath, 'dir');

    // The symlink path lexically looks contained, but realpath reveals it escapes.
    assert.equal(isWithinDir(repoDir, symlinkPath), false);
    assert.equal(isWithinDir(repoDir, join(symlinkPath, 'secret.txt')), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('symlink pointing inside the repo is accepted by isWithinDir', { skip: IS_WIN }, () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'path-contained-symlink-'));
  try {
    const repoDir = join(tmpDir, 'repo');
    const innerDir = join(repoDir, 'inner');
    mkdirSync(innerDir, { recursive: true });

    // Create a symlink inside repoDir that points to innerDir (still contained).
    const symlinkPath = join(repoDir, 'good-link');
    symlinkSync(innerDir, symlinkPath, 'dir');

    assert.equal(isWithinDir(repoDir, symlinkPath), true);
    assert.equal(isWithinDir(repoDir, join(symlinkPath, 'file.txt')), true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('non-existent paths fall back to lexical containment (partial builds)', () => {
  // When the target doesn't exist yet (e.g., during a build), the helper must
  // still use lexical normalisation and not throw or crash.
  const fakeBase = join(REPO_ROOT, 'nonexistent-base-xyz');
  const fakeTarget = join(fakeBase, 'output', 'file.json');
  // The target is lexically inside fakeBase, so it should pass.
  assert.equal(isWithinDir(fakeBase, fakeTarget), true);
  // But a traversal escape is still caught.
  const escapeTarget = join(fakeBase, '..', '..', '..', 'etc', 'passwd');
  assert.equal(isWithinDir(fakeBase, escapeTarget), false);
});

test('resolveContained returns realpath for existing symlink targets', { skip: IS_WIN }, () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'path-contained-resolve-'));
  try {
    const repoDir = join(tmpDir, 'repo');
    const innerDir = join(repoDir, 'real-dir');
    mkdirSync(innerDir, { recursive: true });
    writeFileSync(join(innerDir, 'test.txt'), 'hello');

    const symlinkDir = join(repoDir, 'link-dir');
    symlinkSync(innerDir, symlinkDir, 'dir');

    // resolveContained should return the realpath, not the symlink path.
    const result = resolveContained('link-dir/test.txt', repoDir, 'test');
    assert.equal(result, join(innerDir, 'test.txt'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

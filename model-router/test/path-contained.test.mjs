// Unit tests for the shared path-containment helper (issue #372).
// Covers the robust `relative`-based semantics migrated from build-data.mjs,
// including the Windows case-insensitivity scenario and out-of-repo rejection.

import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

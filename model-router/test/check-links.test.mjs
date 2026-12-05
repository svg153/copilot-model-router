// Regression gate for #359: scripts/check-links.mjs must never probe (stat)
// paths that resolve outside the repo root. A markdown file with a traversal
// link like `../../etc/passwd` must be reported as OUTSIDE (and not treated as
// a path-existence oracle), while legitimate relative links that stay inside
// the repo (e.g. `../README.md` from docs/) must keep resolving normally.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isWithinRepo, checkLinks } from '../../scripts/check-links.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-links.mjs');

// ── Unit: containment helper ────────────────────────────────────────────────

test('isWithinRepo accepts paths inside the root', () => {
  const root = resolve('repo');
  assert.equal(isWithinRepo(resolve(root, 'docs', 'a.md'), root), true);
  assert.equal(isWithinRepo(root, root), true);
});

test('isWithinRepo rejects traversal that escapes the root', () => {
  const root = resolve('repo');
  assert.equal(isWithinRepo(resolve(root, 'docs', '..', '..', 'etc', 'passwd'), root), false);
  assert.equal(isWithinRepo(resolve(root, '..', 'secret'), root), false);
});

test('isWithinRepo rejects a sibling sharing the root name as prefix', () => {
  const root = resolve('repo');
  // repo-evil starts with "repo" but is NOT inside repo.
  assert.equal(isWithinRepo(resolve(root + '-evil', 'x.md'), root), false);
});

// ── Integration: checkLinks against a temp repo box ─────────────────────────

test('checkLinks flags out-of-repo links and keeps legit links valid', () => {
  const base = mkdtempSync(join(tmpdir(), 'check-links-359-'));
  try {
    const root = join(base, 'repo');
    const docs = join(root, 'docs');
    mkdirSync(docs, { recursive: true });

    // A real file living OUTSIDE the repo root (2 levels up from docs/).
    const outsideFile = join(base, 'secret.txt');
    writeFileSync(outsideFile, 'top secret\n', 'utf8');

    // Legit internal targets.
    writeFileSync(join(root, 'README.md'), '# readme\n', 'utf8');
    writeFileSync(join(docs, 'notes.md'), '# notes\n', 'utf8');

    const index = [
      '# index',
      '',
      '[same dir](notes.md)',
      '[parent readme](../README.md)',
      '[escape existing](../../secret.txt)',
      '[escape missing](../../does-not-exist-xyz)',
      '[gone inside](missing.md)',
      '[external](https://example.com/x)',
      '[anchor](#index)',
      '',
    ].join('\n');
    writeFileSync(join(docs, 'index.md'), index, 'utf8');

    const { checked, problems } = checkLinks(docs, root);

    const text = problems.join('\n');

    // Legit links: no problems reported for them.
    assert.ok(!text.includes('notes.md'), 'same-dir link must be valid');
    assert.ok(!text.includes('README.md'), '../README.md from docs/ must stay valid');

    // Traversal links: OUTSIDE, regardless of whether the target exists.
    assert.ok(
      problems.some((p) => p.startsWith('OUTSIDE:') && p.includes('../../secret.txt')),
      'existing out-of-repo link must be OUTSIDE (never treated as valid)',
    );
    assert.ok(
      problems.some((p) => p.startsWith('OUTSIDE:') && p.includes('../../does-not-exist-xyz')),
      'missing out-of-repo link must be OUTSIDE, not BROKEN',
    );
    // It must NOT be reported as BROKEN (that would leak existence semantics).
    assert.ok(
      !problems.some((p) => p.startsWith('BROKEN:') && p.includes('secret.txt')),
      'out-of-repo link must not fall through to the exists() check',
    );

    // Inside-but-missing stays BROKEN.
    assert.ok(
      problems.some((p) => p.startsWith('BROKEN:') && p.includes('missing.md')),
      'missing in-repo link must be BROKEN',
    );

    // External + anchor links are skipped (not counted).
    assert.equal(checked, 5, 'only the 5 non-anchor internal links are counted');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ── End-to-end: CLI exit code and output ────────────────────────────────────

test('CLI exits 1 and prints OUTSIDE for a traversal link', () => {
  const base = mkdtempSync(join(tmpdir(), 'check-links-cli-359-'));
  try {
    const root = join(base, 'repo');
    const docs = join(root, 'docs');
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, 'index.md'), '[x](../../etc/passwd)\n', 'utf8');

    const res = spawnSync(process.execPath, [SCRIPT, docs], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, 'CLI must fail on out-of-repo link');
    assert.match(res.stderr, /OUTSIDE:/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('CLI exits 0 on the real docs/ tree (no regressions)', () => {
  const res = spawnSync(process.execPath, [SCRIPT], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `expected clean run, got:\n${res.stdout}\n${res.stderr}`);
});

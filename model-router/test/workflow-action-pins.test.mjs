// Guard #428: every `uses:` in .github/workflows/*.yml must reference an
// action pinned to a full 40-hex commit SHA, never a movable tag or branch
// ref (e.g. @v7). Movable refs are a supply-chain risk: the same ref can be
// repointed at malicious code after review. Dependabot (github-actions)
// updates the SHAs automatically, so pinned refs stay current.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowsDir = join(repoRoot, '.github', 'workflows');

// `uses: owner/repo@ref` with optional leading whitespace and trailing comment.
// Matches both `- uses:` (step list item) and bare `uses:` forms.
const USES_RE = /^\s*(?:-\s+)?uses:\s*(\S+?)\s*(?:#.*)?$/;
const SHA_RE = /^[0-9a-f]{40}$/;

async function workflowFiles() {
  if (!existsSync(workflowsDir)) return [];
  return readdirSync(workflowsDir)
    .filter((name) => /\.(?:yml|yaml)$/.test(name))
    .sort()
    .map((name) => join(workflowsDir, name));
}

/**
 * Extract every `uses:` ref from a workflow file. Returns
 * [{ line, uses, ref }] for each matching line (1-based).
 */
function extractUses(content) {
  const results = [];
  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    const match = USES_RE.exec(line);
    if (!match) return;
    const uses = match[1];
    const at = uses.lastIndexOf('@');
    results.push({
      line: index + 1,
      uses,
      ref: at === -1 ? null : uses.slice(at + 1),
    });
  });
  return results;
}

test('workflows: every uses: is pinned to a full 40-hex SHA (guard #428)', async () => {
  const files = await workflowFiles();
  assert.ok(files.length > 0, 'expected at least one workflow file in .github/workflows/');

  const violations = [];
  let totalUses = 0;
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    for (const { line, uses, ref } of extractUses(content)) {
      totalUses += 1;
      if (ref === null || !SHA_RE.test(ref)) {
        violations.push(`${file.replace(/\\/g, '/')}:${line}: ${uses} is not a 40-hex SHA`);
      }
    }
  }

  assert.ok(totalUses > 0, 'expected at least one uses: directive to guard');
  assert.deepEqual(
    violations,
    [],
    `Unpinned action refs found (use a full 40-hex commit SHA, e.g. owner/action@<sha> # v1.2.3):\n${violations.join('\n')}`
  );
});

test('workflows: pinned SHA refs carry a version comment (guard #428)', async () => {
  const files = await workflowFiles();
  const missingComment = [];
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = USES_RE.exec(line);
      if (!match) return;
      const uses = match[1];
      const at = uses.lastIndexOf('@');
      if (at === -1) return;
      const ref = uses.slice(at + 1);
      if (SHA_RE.test(ref) && !/#\s*v/.test(line)) {
        missingComment.push(`${file.replace(/\\/g, '/')}:${index + 1}: ${uses} lacks "# vX.Y.Z" comment`);
      }
    });
  }
  assert.deepEqual(missingComment, [], `SHA-pinned uses: missing version comment:\n${missingComment.join('\n')}`);
});

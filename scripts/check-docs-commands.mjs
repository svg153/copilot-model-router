#!/usr/bin/env node
// Issue #768: docs test-command gate.
//
// The stale prose `node --test model-router/test/` (a bare directory argument)
// must not reappear in any markdown file: it fails on Node 22/24 (node tries to
// load the directory as an entry module — MODULE_NOT_FOUND) and omits the
// NODE_ENV=test env var that scripts/run-tests.mjs injects for the fs/fsync
// seams. The canonical command is `npm test`.
//
// docs/testing-ci.md is exempt: its CI-description prose legitimately quotes
// historical workflow commands. Non-markdown files (workflows, tests) are out
// of scope — they may invoke `node --test` with explicit file/glob arguments.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const BANNED_PROSE = 'node --test model-router/test/';

// Files whose prose describes CI and may quote workflow commands verbatim.
const EXEMPT_FILES = new Set(['docs/testing-ci.md']);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.venv']);

/** Collect every tracked-style markdown file under the repo root. */
export function collectMarkdownFiles(root = repoRoot, acc = []) {
  for (const entry of readdirSync(root)) {
    // Hidden dirs like .agents/ and .github/ ARE in scope (they hold docs);
    // only the git internals and build/output dirs are skipped.
    if (entry === sep || SKIP_DIRS.has(entry)) continue;
    const full = join(root, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      collectMarkdownFiles(full, acc);
    } else if (entry.toLowerCase().endsWith('.md')) {
      acc.push(full);
    }
  }
  return acc;
}

/** Full check: returns an array of problem descriptions (empty = green). */
export function checkDocsCommands(files = collectMarkdownFiles()) {
  const problems = [];
  for (const file of files) {
    const rel = relative(repoRoot, file).split(sep).join('/');
    if (EXEMPT_FILES.has(rel)) continue;
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (line.includes(BANNED_PROSE)) {
        problems.push(
          `${rel}:${i + 1}: prosa obsoleta «${BANNED_PROSE}» — usa \`npm test\` ` +
          '(scripts/run-tests.mjs inyecta NODE_ENV=test; ver #768).'
        );
      }
    });
  }
  return problems;
}

const isMain = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const problems = checkDocsCommands();
  if (problems.length === 0) {
    console.log('OK — ningún fichero .md cita el comando obsoleto «' + BANNED_PROSE + '».');
    process.exit(0);
  }
  console.error('ERROR: ' + problems.length + ' aparición(es) del comando obsoleto de tests (#768):');
  for (const p of problems) console.error('  – ' + p);
  process.exit(1);
}

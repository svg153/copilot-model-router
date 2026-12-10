#!/usr/bin/env node
// Issue #768: docs test-command gate.
//
// The stale prose `node --test model-router/test/` (a bare directory argument)
// must not reappear in any markdown file: it fails on Node 22/24 (node tries to
// load the directory as an entry module — MODULE_NOT_FOUND) and omits the
// NODE_ENV=test env var that scripts/run-tests.mjs injects for the fs/fsync
// seams. The canonical command is `npm test`.
//
// The thematic docs split out of docs/testing-ci.md by issue #923
// (docs/testing.md, docs/ci.md, docs/e2e.md) are exempt: their
// CI-description prose legitimately quotes historical workflow commands. Non-markdown files (workflows, tests) are out
// of scope — they may invoke `node --test` with explicit file/glob arguments.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const BANNED_PROSE = 'node --test model-router/test/';

// Files whose prose describes CI and may quote workflow commands verbatim.
const EXEMPT_FILES = new Set(['docs/testing.md', 'docs/ci.md', 'docs/e2e.md']);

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

// ── Issue #818: README command table <-> package.json scripts ──────────────
//
// The BANNED_PROSE scan (#768) only catches stale test prose; README<->
// package.json misalignments (missing rows, wrong e2e:all composition) can
// survive whole rounds otherwise. Two extra gates:
//   (a) every package.json script must appear in at least one command-table
//       row (`| ...`) of README.md or README.en.md — or be explicitly
//       whitelisted below as an auxiliary script;
//   (b) the e2e:all composition declared in the README tables must match the
//       `npm run X` chain declared in package.json, in order.

export const README_NAMES = ['README.md', 'README.en.md'];

// Auxiliary scripts exempt from the README-table requirement (issue #818).
// Keep this list empty when possible; document why before adding an entry.
export const AUX_SCRIPT_WHITELIST = new Set([
  // One-shot repository-administration script (docs/branch-protection.md);
  // mentioned in README prose but not part of the everyday command table.
  'apply:branch-protection',
]);

/** Command invocations that document a script outside the `npm run <name>` form. */
const ALT_INVOCATIONS = { test: ['npm test'] };

/** True when `line` is a command-table row mentioning the script invocation. */
function isTableLineWithInvocation(line, invocation) {
  return line.trimStart().startsWith('|') && line.includes(invocation);
}

/**
 * Gate (a): every script in `scripts` is cited in a command-table row of at
 * least one README (or whitelisted). Returns problem descriptions.
 */
export function checkScriptsDocumented(scripts, readmeTexts, whitelist = AUX_SCRIPT_WHITELIST) {
  const problems = [];
  const lines = readmeTexts.flatMap((text) => text.split(/\r?\n/));
  for (const name of Object.keys(scripts)) {
    if (whitelist.has(name)) continue;
    const invocations = [`npm run ${name}`, ...(ALT_INVOCATIONS[name] ?? [])];
    const found = invocations.some((inv) => lines.some((line) => isTableLineWithInvocation(line, inv)));
    if (!found) {
      problems.push(
        `README: «npm run ${name}» no aparece en ninguna tabla de comandos de ` +
        `${README_NAMES.join('/')} — añade una fila a la tabla de comandos, o ` +
        '(si es un script auxiliar) a AUX_SCRIPT_WHITELIST en scripts/check-docs-commands.mjs ' +
        '(issue #818).'
      );
    }
  }
  return problems;
}

/** Extract the `npm run X` chain declared by a composition script value. */
export function parseComposition(value) {
  const tokens = [];
  for (const match of String(value).matchAll(/npm run ([A-Za-z0-9:_.-]+)/g)) {
    tokens.push(match[1]);
  }
  return tokens;
}

/**
 * Gate (b): the README table row for `npm run e2e:all` must declare the same
 * composition (same `npm run` tokens, in the same order) as package.json.
 */
export function checkE2eAllComposition(scripts, readmeTexts) {
  const problems = [];
  const declared = scripts['e2e:all'];
  if (typeof declared !== 'string') return problems;
  const tokens = parseComposition(declared);
  if (tokens.length === 0) return problems;
  const expected = tokens.join(' + ');
  for (const text of readmeTexts) {
    for (const line of text.split(/\r?\n/)) {
      if (!isTableLineWithInvocation(line, 'npm run e2e:all')) continue;
      let last = -1;
      let ok = true;
      for (const token of tokens) {
        // Backtick-wrapped so `e2e` does not match inside `e2e:errors`.
        const idx = line.indexOf('`' + token + '`');
        if (idx <= last) { ok = false; break; }
        last = idx;
      }
      if (!ok) {
        problems.push(
          'README: la composición declarada de «npm run e2e:all» no coincide con ' +
          `package.json (${expected}) — actualiza la fila de la tabla de comandos ` +
          'en ambos README (issue #818).'
        );
      }
    }
  }
  return problems;
}

/** Read the README command-table sources from the repo root. */
export function readReadmeTexts(root = repoRoot) {
  return README_NAMES
    .map((name) => join(root, name))
    .filter((file) => { try { return statSync(file).isFile(); } catch { return false; } })
    .map((file) => readFileSync(file, 'utf8'));
}

/** Package.json scripts of the repo (or a provided root). */
export function readPackageScripts(root = repoRoot) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return pkg.scripts ?? {};
}

const isMain = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const problems = checkDocsCommands();
  const scripts = readPackageScripts();
  const readmeTexts = readReadmeTexts();
  problems.push(...checkScriptsDocumented(scripts, readmeTexts));
  problems.push(...checkE2eAllComposition(scripts, readmeTexts));
  if (problems.length === 0) {
    console.log('OK — sin prosa obsoleta (#768) y las tablas de comandos de los README ' +
      'coinciden con package.json (scripts documentados y composición de e2e:all, #818).');
    process.exit(0);
  }
  console.error('ERROR: ' + problems.length + ' problema(s) de documentación de comandos:');
  for (const p of problems) console.error('  – ' + p);
  process.exit(1);
}

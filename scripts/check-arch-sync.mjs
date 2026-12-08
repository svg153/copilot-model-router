#!/usr/bin/env node
// Issue #691: architecture↔code sync gate for the READMEs.
//
// Verifies that every module/file referenced in README.md (ES) and
// README.en.md (EN) actually exists in the repo, and that every command the
// READMEs mention resolves: `npm run X` must exist in package.json scripts
// and `node scripts/Y.mjs` must exist on disk. Complements the existing
// readme gates (scripts/check-readme.mjs — figures, scripts/check-readme-i18n.mjs
// — ES/EN parity) with a third axis: documentation references must not drift
// away from the code they describe.
//
// Extraction rules (inline backtick tokens in both files):
//   1. tokens containing `/` are repo-relative paths (files or directories)
//      and must exist under the repo root — except RUNTIME_PATHS, which are
//      files saved under COPILOT_HOME at runtime, not repo content;
//   2. well-known root files (README.md, package.json, …) must exist at root;
//   3. bare module/doc/workflow filenames (client-sse.mjs, refresh-data.yml…)
//      must exist SOMEWHERE in the repo (basename match, node_modules/.git
//      excluded); bare runtime config names (routing.json, settings.json,
//      routers.json) are intentionally not checked because they live under
//      COPILOT_HOME, not in the repo.
// Commands: `npm run X` → package.json scripts; `node <file.mjs>` → on disk.
// Flags-only invocations (`node --check`, `node --test`) are ignored.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const README_ES_PATH = resolve(repoRoot, 'README.md');
export const README_EN_PATH = resolve(repoRoot, 'README.en.md');
const PACKAGE_PATH = resolve(repoRoot, 'package.json');

// Runtime paths the READMEs legitimately mention but that live under
// COPILOT_HOME at runtime, never committed to the repo.
export const RUNTIME_PATHS = new Set([
  'artifacts/routing.json',
  'artifacts/routing.json.bak',
  'model-router/artifacts/routing.json',
  'routers/',
  'routers.bak/',
]);

// Path-looking tokens that are not repo paths at all: generated directories
// and MIME types quoted in prose.
export const NON_REPO_TOKENS = new Set([
  'node_modules/',
  'text/event-stream',
]);

// Root-level files that the READMEs reference by bare name.
const ROOT_FILES = new Set([
  'README.md',
  'README.en.md',
  'package.json',
  'CHANGELOG.md',
  'CHANGELOG-history.md',
  'eslint.config.mjs',
]);

// Bare-name tokens are searched across the repo (see rule 3). The extension
// whitelist keeps runtime identifiers (`meta.counts`, `BOOT.routerToken`,
// `models.list`, `vX.Y.Z`, …) and runtime config names (`routing.json`,
// `settings.json`, `routers.json`) out of the check.
const BARE_FILE_RE = /^[\w.-]+\.(?:mjs|cjs|js|mts|cts|ts|md|yml|yaml)$/;
// Path-like tokens: at least one `/`, optional trailing slash.
const PATHISH_RE = /^[\w.-]+(?:\/[\w.-]*)+\/?$/;

// Directories skipped when building the basename index.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out']);

export function normalizeEol(text) {
  return text.replace(/\r\n/g, '\n');
}

/** Collect every file basename present in the repo (for rule 3). */
export function collectBasenames(root) {
  const names = new Set();
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full);
      else names.add(entry);
    }
  };
  walk(root);
  return names;
}

/** Read package.json script names (for the `npm run X` gate). */
export function readScriptNames(pkgPath = PACKAGE_PATH) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  return new Set(Object.keys(pkg.scripts ?? {}));
}

/**
 * Extract references from one README text. Returns one entry per problem-free
 * candidate reference: { line (1-based), kind, value }.
 * kind ∈ 'path' | 'root-file' | 'bare-file' | 'npm-script' | 'node-file'.
 */
export function extractRefs(text) {
  const refs = [];
  const lines = normalizeEol(text).split('\n');
  lines.forEach((lineText, idx) => {
    const line = idx + 1;
    // 1) Inline backtick tokens.
    const tokenRe = /`([^`\n]+)`/g;
    let m;
    while ((m = tokenRe.exec(lineText)) !== null) {
      const tok = m[1].trim();
      if (RUNTIME_PATHS.has(tok) || NON_REPO_TOKENS.has(tok)) continue;
      if (PATHISH_RE.test(tok)) {
        refs.push({ line, kind: 'path', value: tok.replace(/\/+$/, '') });
      } else if (ROOT_FILES.has(tok)) {
        refs.push({ line, kind: 'root-file', value: tok });
      } else if (BARE_FILE_RE.test(tok)) {
        refs.push({ line, kind: 'bare-file', value: tok });
      }
      // Everything else (meta.counts, routing.json, BOOT.routerToken, …) is
      // an identifier or runtime config name, not a repo reference.
    }
    // 2) `npm run X` commands.
    const npmRe = /\bnpm run ([\w:-]+)/g;
    while ((m = npmRe.exec(lineText)) !== null) {
      refs.push({ line, kind: 'npm-script', value: m[1] });
    }
    // 3) `node <file>` invocations with a literal file argument (flags-only
    //    invocations like `node --check` / `node --test` never match).
    const nodeRe = /\bnode\s+((?:\.{0,2}\/)?[\w./-]+\.(?:mjs|cjs|js))\b/g;
    while ((m = nodeRe.exec(lineText)) !== null) {
      if (RUNTIME_PATHS.has(m[1])) continue;
      refs.push({ line, kind: 'node-file', value: m[1] });
    }
  });
  return refs;
}

/**
 * Check one README text against the repo. Returns problem strings
 * (empty = green). `basenames` and `scriptNames` are injectable for tests.
 */
export function checkReadmeRefs(text, label, { root = repoRoot, basenames, scriptNames } = {}) {
  const problems = [];
  const names = basenames ?? collectBasenames(root);
  const scripts = scriptNames ?? readScriptNames();
  for (const ref of extractRefs(text)) {
    if (ref.kind === 'path' || ref.kind === 'root-file' || ref.kind === 'node-file') {
      if (!existsSync(resolve(root, ref.value))) {
        problems.push(`${label}:${ref.line}: ${ref.kind} «${ref.value}» no existe en el repo.`);
      }
    } else if (ref.kind === 'bare-file') {
      if (!names.has(ref.value)) {
        problems.push(`${label}:${ref.line}: módulo/doc «${ref.value}» no se encuentra en ningún archivo del repo.`);
      }
    } else if (ref.kind === 'npm-script') {
      if (!scripts.has(ref.value)) {
        problems.push(`${label}:${ref.line}: «npm run ${ref.value}» no existe en package.json scripts.`);
      }
    }
  }
  return problems;
}

/** Full check over both language files: returns problems ([] = green). */
export function checkArchSync(esText, enText, opts = {}) {
  return [
    ...checkReadmeRefs(esText, 'README.md', opts),
    ...checkReadmeRefs(enText, 'README.en.md', opts),
  ];
}

// ── Main ────────────────────────────────────────────────────────────────────

const isMain = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const opts = { root: repoRoot };
  const es = readFileSync(README_ES_PATH, 'utf8');
  const en = readFileSync(README_EN_PATH, 'utf8');
  const problems = checkArchSync(es, en, opts);
  if (problems.length === 0) {
    const esCount = extractRefs(normalizeEol(es)).length;
    const enCount = extractRefs(normalizeEol(en)).length;
    console.log(`OK — README ES/EN en sync con el código (${esCount} + ${enCount} referencias verificadas).`);
    process.exit(0);
  }
  console.error('ERROR: ' + problems.length + ' referencia(s) de arquitectura en drift (issue #691):');
  for (const p of problems) console.error('  – ' + p);
  process.exit(1);
}

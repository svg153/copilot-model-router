#!/usr/bin/env node
// Issue #691: architecture↔code sync gate for the READMEs.
// Issue #708: extends the gate to docs/architecture/*.md and adds grep-style
// assertion checks for the structural claims those docs make about the server.
//
// Verifies that every module/file referenced in README.md (ES),
// README.en.md (EN) and docs/architecture/*.md actually exists in the repo,
// that every command mentioned resolves (`npm run X` must exist in
// package.json scripts, `node scripts/Y.mjs` on disk), and that the
// layering claims documented for the server modules hold against the real
// import graph. Complements the existing readme gates
// (scripts/check-readme.mjs — figures, scripts/check-readme-i18n.mjs —
// ES/EN parity) with a third axis: documentation references must not drift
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
//
// docs/architecture/* additions (#708):
//   4. path tokens resolve against the repo root first, then the doc's own
//      directory (doc-relative links), then `model-router/` — the architecture
//      docs cite modules relative to the package root (`renderer/`,
//      `server/routes.mjs`, `routing/catalog.mjs`);
//   5. relative import citations (`./http.mjs`, `../errors.mjs`) describe the
//      intra-module import graph, not repo paths, and are skipped — the
//      layering assertions below cover the structural claims instead;
//   6. assertion checks (checkServerLayering) verify the cycle-free claims the
//      docs make about server/http.mjs and server/sse.mjs against the real
//      import statements (grep-style, injectable sources for tests).

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const README_ES_PATH = resolve(repoRoot, 'README.md');
export const README_EN_PATH = resolve(repoRoot, 'README.en.md');
const PACKAGE_PATH = resolve(repoRoot, 'package.json');

// #708: architecture docs scope and the package-relative module root the docs
// cite paths against (renderer/, server/routes.mjs, routing/…).
export const ARCH_DOCS_DIR = 'docs/architecture';
export const PACKAGE_DIR = 'model-router';
// Relative import citations in prose (`./http.mjs`, `../errors.mjs`): they
// name edges of the module-internal import graph, never repo paths.
const DOC_RELATIVE_RE = /^[./]{1,2}\//;

// Runtime paths the READMEs legitimately mention but that live under
// COPILOT_HOME at runtime, never committed to the repo.
export const RUNTIME_PATHS = new Set([
  'artifacts/routing.json',
  'artifacts/routing.json.bak',
  'artifacts/routing.json.corrupt',
  'model-router/artifacts/routing.json',
  // Issue #898: the durable decision log lives under COPILOT_HOME too.
  'artifacts/routing-history.json',
  'artifacts/routing-history.json.corrupt',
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
 * Check one text against the repo. Returns problem strings
 * (empty = green). `basenames` and `scriptNames` are injectable for tests.
 * When `docDir` is given (docs/architecture mode, #708) path tokens also
 * resolve against the doc's own directory and against `model-router/`
 * (the package root the architecture docs cite), and relative import
 * citations (`./x.mjs`, `../x.mjs`) are skipped — see DOC_RELATIVE_RE.
 */
export function checkReadmeRefs(text, label, { root = repoRoot, docDir, basenames, scriptNames } = {}) {
  const problems = [];
  const names = basenames ?? collectBasenames(root);
  const scripts = scriptNames ?? readScriptNames();
  const resolves = (value) => {
    if (existsSync(resolve(root, value))) return true;
    if (docDir) {
      if (existsSync(resolve(docDir, value))) return true;
      if (existsSync(resolve(root, PACKAGE_DIR, value))) return true;
    }
    return false;
  };
  for (const ref of extractRefs(text)) {
    if (docDir && DOC_RELATIVE_RE.test(ref.value)) continue;
    if (ref.kind === 'path' || ref.kind === 'root-file' || ref.kind === 'node-file') {
      if (!resolves(ref.value)) {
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

/** #708: every docs/architecture/*.md path under the repo root, sorted. */
export function listArchDocs(root = repoRoot) {
  const dir = resolve(root, ARCH_DOCS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => join(dir, f));
}

/** #708: run the reference check over every docs/architecture/*.md file. */
export function checkArchDocs({ root = repoRoot } = {}) {
  const problems = [];
  const names = collectBasenames(root);
  const scripts = readScriptNames();
  for (const docPath of listArchDocs(root)) {
    const label = `${ARCH_DOCS_DIR}/${basename(docPath)}`;
    const text = readFileSync(docPath, 'utf8');
    problems.push(...checkReadmeRefs(text, label, {
      root,
      docDir: dirname(docPath),
      basenames: names,
      scriptNames: scripts,
    }));
  }
  return problems;
}

/** Collect the module specifiers of every `import … from "…"` statement. */
export function importedSpecifiers(text) {
  const specs = [];
  const re = /^\s*import\s+(?:[\w*{}\s,]*?\sfrom\s+)?["']([^"']+)["']/gm;
  let m;
  while ((m = re.exec(text)) !== null) specs.push(m[1]);
  return specs;
}

// #708: grep-style assertion checks for the structural claims the
// architecture docs make about the server layers (docs/architecture/server.md
// and data-pipeline.md). Each rule names the module (keyed by basename under
// model-router/server/) and asserts something about its relative imports.
export const SERVER_LAYERING_RULES = [
  {
    module: 'http.mjs',
    claim: 'http.mjs no depende de ningún otro módulo server/* (capa libre de ciclos, server.md/data-pipeline.md)',
    // Sibling imports (`./x.mjs`) and explicit `../server/…` imports both
    // point inside the server layer and would break the claim.
    violates: (spec) => spec.startsWith('./') || spec.startsWith('../server/'),
  },
  {
    module: 'sse.mjs',
    claim: 'sse.mjs solo importa ./http.mjs; cualquier otro import relativo viola la regla (server.md)',
    // Any relative import other than ./http.mjs contradicts the claim (the
    // rule is stricter than "never routes/persistence": even ../routing.mjs is
    // rejected, as documented in server.md — issue #724).
    violates: (spec) => spec !== './http.mjs',
  },
];

/**
 * Run the server-layering assertions against `sources`, an object mapping
 * server module basenames ('http.mjs', 'sse.mjs') to file text. Injectable
 * for tests; defaults to the real files under model-router/server/.
 */
export function checkServerLayering(sources, { root = repoRoot } = {}) {
  const problems = [];
  for (const rule of SERVER_LAYERING_RULES) {
    let text = sources[rule.module];
    if (text === undefined) {
      text = readFileSync(resolve(root, PACKAGE_DIR, 'server', rule.module), 'utf8');
    }
    for (const spec of importedSpecifiers(text)) {
      if (!spec.startsWith('.')) continue; // node:* imports never touch the layer
      if (rule.violates(spec)) {
        problems.push(`server layering: model-router/server/${rule.module} importa «${spec}», contradice: ${rule.claim}.`);
      }
    }
  }
  return problems;
}

/** #708: assertion checks over docs/architecture claims (grep-style). */
export function checkArchAssertions({ root = repoRoot } = {}) {
  return checkServerLayering({}, { root });
}

/** Full check over both language files: returns problems ([] = green). */
export function checkArchSync(esText, enText, opts = {}) {
  return [
    ...checkReadmeRefs(esText, 'README.md', opts),
    ...checkReadmeRefs(enText, 'README.en.md', opts),
    ...checkArchDocs(opts),
    ...checkArchAssertions(opts),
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
    const docCount = listArchDocs(repoRoot).length;
    console.log(`OK — README ES/EN, ${docCount} docs de ${ARCH_DOCS_DIR}/* y aserciones de server en sync con el código (${esCount} + ${enCount} referencias, ${SERVER_LAYERING_RULES.length} aserciones de layering).`);
    process.exit(0);
  }
  console.error('ERROR: ' + problems.length + ' referencia(s)/aserción(es) de arquitectura en drift (issues #691/#708):');
  for (const p of problems) console.error('  – ' + p);
  process.exit(1);
}

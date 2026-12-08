// Regression gate for #691: every module/file referenced in README.md (ES)
// and README.en.md (EN) must exist in the repo, and every command mentioned
// (`npm run X`, `node scripts/Y.mjs`) must resolve against package.json /
// disk. Extended by #708 to docs/architecture/*.md (same reference rules,
// package-relative resolution) plus grep-style assertions for the server
// layering claims. Complements check-readme.test.mjs (figures) and
// readme-i18n.test.mjs (parity) with a third axis: documentation references
// must not drift from the code they describe.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractRefs,
  checkReadmeRefs,
  checkArchSync,
  checkArchDocs,
  checkArchAssertions,
  checkServerLayering,
  importedSpecifiers,
  listArchDocs,
  ARCH_DOCS_DIR,
  collectBasenames,
  readScriptNames,
} from '../../scripts/check-arch-sync.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readmeEs = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');
const readmeEn = readFileSync(resolve(repoRoot, 'README.en.md'), 'utf8');

// ---- 1. The real READMEs pass the gate -------------------------------------
test('README ES/EN references are in sync with the repo (drift gate)', () => {
  const problems = checkArchSync(readmeEs, readmeEn, { root: repoRoot });
  assert.deepEqual(problems, [], `broken README references: ${problems.join('; ')}`);
});

// ---- 2. Extractor basics -----------------------------------------------------
test('extractRefs collects paths, bare files, npm scripts and node files', () => {
  const text = [
    'Usa `docs/configuration.md` y `model-router/server/`.',
    'El módulo `client-sse.mjs` vive en el repo.',
    'Ejecuta `npm run lint` o `node scripts/smoke.mjs`.',
    'Ignora `node --check` y `meta.counts` y `routing.json`.',
  ].join('\n');
  const refs = extractRefs(text);
  const kinds = refs.map((r) => `${r.kind}:${r.value}`);
  assert.ok(kinds.includes('path:docs/configuration.md'));
  assert.ok(kinds.includes('path:model-router/server'));
  assert.ok(kinds.includes('bare-file:client-sse.mjs'));
  assert.ok(kinds.includes('npm-script:lint'));
  assert.ok(kinds.includes('node-file:scripts/smoke.mjs'));
  // Flags-only node invocations, identifiers and runtime config names are
  // never treated as repo references.
  assert.ok(!kinds.some((k) => k.startsWith('node-file:') && k.includes('--')));
  assert.ok(!kinds.some((k) => k.includes('meta.counts')));
  assert.ok(!kinds.some((k) => k.endsWith('routing.json')));
  // Line numbers are 1-based and point at the right line.
  assert.equal(refs.find((r) => r.kind === 'npm-script').line, 3);
});

test('extractRefs skips runtime paths and non-repo tokens', () => {
  const text = [
    'Estado en `artifacts/routing.json` y `model-router/artifacts/routing.json`.',
    'Snapshots en `routers/` y sidecars en `routers.bak/`.',
    'Content-Type `text/event-stream`, fuera `node_modules/`.',
  ].join('\n');
  assert.deepEqual(extractRefs(text), []);
});

// ---- 3. Drift is flagged ------------------------------------------------------
test('checkReadmeRefs flags a missing path, script and bare file', () => {
  const text = [
    'Ve `docs/does-not-exist.md`.',
    'Corre `npm run no-such-script`.',
    'El archivo `no-such-module.mjs` existe.',
    'Y `node scripts/no-such-script.mjs` también.',
  ].join('\n');
  const problems = checkReadmeRefs(text, 'README.md', {
    root: repoRoot,
    basenames: new Set(),
    scriptNames: new Set(),
  });
  assert.equal(problems.length, 4);
  assert.ok(problems.some((p) => p.includes('README.md:1') && p.includes('docs/does-not-exist.md')));
  assert.ok(problems.some((p) => p.includes('npm run no-such-script')));
  assert.ok(problems.some((p) => p.includes('no-such-module.mjs')));
  assert.ok(problems.some((p) => p.includes('scripts/no-such-script.mjs')));
});

test('checkReadmeRefs tolerates CRLF line endings (Windows checkouts)', () => {
  const crlf = readmeEs.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  assert.ok(crlf.includes('\r\n'), 'fixture must contain CRLF');
  assert.deepEqual(
    checkReadmeRefs(crlf, 'README.md', { root: repoRoot }),
    []
  );
});

// ---- 4. Helpers used by the gate ----------------------------------------------
test('collectBasenames finds repo files and skips node_modules/.git', () => {
  const names = collectBasenames(repoRoot);
  assert.ok(names.has('package.json'));
  assert.ok(names.has('check-arch-sync.mjs'));
  assert.ok(!names.has('.git'));
});

test('readScriptNames returns the package.json script names', () => {
  const scripts = readScriptNames();
  assert.ok(scripts.has('lint'));
  assert.ok(scripts.has('check:readme'));
  assert.ok(scripts.has('check:arch-sync'));
});

// ---- 5. docs/architecture scope (#708) ----------------------------------------
test('listArchDocs discovers every docs/architecture/*.md', () => {
  const docs = listArchDocs(repoRoot);
  assert.ok(docs.length >= 4);
  assert.ok(docs.every((d) => d.endsWith('.md')));
});

test('the real docs/architecture/* pass the reference gate', () => {
  const problems = checkArchDocs({ root: repoRoot });
  assert.deepEqual(problems, [], `broken architecture-doc references: ${problems.join('; ')}`);
});

test('architecture docs resolve package-relative paths and skip import citations', () => {
  // `routing/` only exists under model-router/ (the package root the docs cite);
  // `./http.mjs` is an intra-module import citation, never a repo path;
  // a genuinely missing module must still be flagged.
  const text = [
    'Los módulos viven bajo `routing/` y `server/routes.mjs`.',
    'sse.mjs importa `./http.mjs`; routing importa `../errors.mjs`.',
    'Y `renderer/definitely-not.mjs` existiría.',
  ].join('\n');
  const problems = checkReadmeRefs(text, `${ARCH_DOCS_DIR}/fixture.md`, {
    root: repoRoot,
    docDir: resolve(repoRoot, ARCH_DOCS_DIR),
  });
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes('renderer/definitely-not.mjs'));
});

// ---- 6. Server-layering assertions (#708) --------------------------------------
test('importedSpecifiers collects static imports, including multiline ones', () => {
  const text = [
    'import {',
    '  broadcastRouting,',
    '} from "./sse.mjs";',
    'import { createHash } from "node:crypto";',
  ].join('\n');
  const specs = importedSpecifiers(text);
  assert.ok(specs.includes('./sse.mjs'));
  assert.ok(specs.includes('node:crypto'));
});

test('checkServerLayering passes on the real server modules', () => {
  assert.deepEqual(checkArchAssertions({ root: repoRoot }), []);
});

test('checkServerLayering detects a deliberately broken http.mjs claim', () => {
  // server.md/data-pipeline.md claim http.mjs depends on no other server/*
  // module; importing a sibling must be caught.
  const problems = checkServerLayering({
    'http.mjs': 'import { createHash } from "node:crypto";\nimport { sendJson } from "./sse.mjs";',
    'sse.mjs': 'import { sendJson } from "./http.mjs";',
  });
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes('http.mjs'));
  assert.ok(problems[0].includes('./sse.mjs'));
});

test('checkServerLayering detects sse.mjs importing routes or persistence', () => {
  // server.md claims sse.mjs imports only ./http.mjs (never routes/persistence).
  const problems = checkServerLayering({
    'http.mjs': 'import { createHash } from "node:crypto";',
    'sse.mjs': 'import { sendJson } from "./http.mjs";\nimport { handle } from "./routes.mjs";',
  });
  assert.equal(problems.length, 1);
  assert.ok(problems[0].includes('./routes.mjs'));
});

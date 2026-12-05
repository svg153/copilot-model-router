// Tests para la capa CLI de scripts/generate-release-notes.mjs (issue #321).
//
// Regression: ghJson(args) = JSON.parse(runGh(args)). Varios callers pasaban
// el flag -q a gh, que hace que gh emita TEXTO PLANO (no JSON); JSON.parse de
// ese texto lanza SyntaxError y el script crasheaba en producción.
//
// Fix: los comandos con -q usan ghText; ghJson queda reservado a comandos que
// emiten JSON. Estos tests inyectan un `gh` simulado que imita ese comporta-
// miento (texto plano cuando hay -q, JSON en otro caso) y verifican que ningún
// caller de ghJson pase -q, más un smoke real que ejecuta el script vía CLI.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  createGhHelpers,
  currentRepo,
  latestTag,
  collectChanges,
  groupChanges,
  renderNotes,
} from '../../scripts/generate-release-notes.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// gh simulado: si los args llevan -q devuelve texto plano (como gh real); si
// no, devuelve JSON. Así se reproduce exactamente la causa del crash.
function fakeRun(handlers) {
  return (args) => {
    const key = args.join(' ');
    const out = handlers(key, args);
    if (out === undefined) throw new Error(`gh no mockeado: ${key}`);
    return out;
  };
}

// ── createGhHelpers: ghJson vs ghText ───────────────────────────────────────

test('createGhHelpers.ghJson parsea JSON y ghText devuelve texto plano recortado', () => {
  const gh = createGhHelpers(() => '  {"a":1}\n');
  assert.deepEqual(gh.ghJson([]), { a: 1 });
  assert.equal(gh.ghText([]), '{"a":1}');
});

test('REGRESSION: ghJson sobre texto plano lanza SyntaxError, ghText no', () => {
  // Esto es lo que rompía producción: `gh ... -q .nameWithOwner` => "owner/repo".
  const gh = createGhHelpers(() => 'svg153/copilot-model-router\n');
  assert.throws(() => gh.ghJson([]), SyntaxError);
  assert.equal(gh.ghText([]), 'svg153/copilot-model-router');
});

// ── currentRepo / latestTag usan ghText (manejan -q sin crashear) ───────────

test('currentRepo resuelve el nombre del repo desde la salida de texto plano', () => {
  const gh = createGhHelpers(fakeRun((key) =>
    key.startsWith('repo view') ? 'svg153/copilot-model-router\n' : undefined));
  assert.equal(currentRepo(gh), 'svg153/copilot-model-router');
});

test('latestTag devuelve la etiqueta desde texto plano y null si viene vacío', () => {
  const withTag = createGhHelpers(fakeRun((key) =>
    key.startsWith('release list') ? 'v1.0.99\n' : undefined));
  assert.equal(latestTag(withTag), 'v1.0.99');
  const empty = createGhHelpers(fakeRun((key) =>
    key.startsWith('release list') ? '\n' : undefined));
  assert.equal(latestTag(empty), null);
});

// ── Auditoría: ghJson NUNCA recibe -q ───────────────────────────────────────

function recordingGh(prsJson) {
  const jsonCalls = [];
  const textCalls = [];
  const gh = {
    ghJson: (args) => { jsonCalls.push(args); return JSON.parse(prsJson(args)); },
    ghText: (args) => { textCalls.push(args); return 'plain'; },
  };
  return { gh, jsonCalls, textCalls };
}

test('collectChanges: ningún caller de ghJson pasa el flag -q', () => {
  const prsJson = (args) => (args[0] === 'pr' ? '[]' : '{"labels":[]}');
  const { gh, jsonCalls } = recordingGh(prsJson);
  collectChanges('o/r', '2026-01-01', gh);
  for (const args of jsonCalls) {
    assert.ok(!args.includes('-q'), `ghJson recibió -q: ${args.join(' ')}`);
    assert.ok(args.includes('--json'), `ghJson debería usarse solo con --json: ${args.join(' ')}`);
  }
});

test('collectChanges: la fecha del tag se resuelve por ghText (usa -q) sin crashear', () => {
  const { gh, textCalls } = recordingGh(() => '[]');
  // from = tag (no fecha) => pasa por gh release view ... -q .publishedAt
  const res = collectChanges('o/r', 'v1.0.99', gh);
  const releaseView = textCalls.find((a) => a[0] === 'release' && a[1] === 'view');
  assert.ok(releaseView, 'gh release view debe ir por ghText');
  assert.ok(releaseView.includes('-q'), 'la salida -q va por ghText');
  assert.deepEqual(res, { prs: [], issueLabels: {} });
});

// ── Pipeline end-to-end con gh mockeado (no crashea, produce notas) ─────────

test('pipeline completo: collectChanges + groupChanges + renderNotes sin crash', () => {
  const prsPayload = JSON.stringify([
    {
      number: 7,
      title: 'Add widget',
      url: 'https://github.com/o/r/pull/7',
      labels: [{ name: 'enhancement' }],
      body: 'Closes #3',
      mergedAt: '2026-01-02T00:00:00Z',
    },
  ]);
  const gh = createGhHelpers(fakeRun((key) => {
    if (key.startsWith('pr list')) return prsPayload;
    if (key.startsWith('issue view')) return JSON.stringify({ labels: [{ name: 'bug' }] });
    if (key.startsWith('release view')) return '2026-01-01T00:00:00Z\n';
    return undefined;
  }));
  // tag de partida => fuerza la rama -q de release view (la que crasheaba antes)
  const { prs, issueLabels } = collectChanges('o/r', 'v1.0.0', gh);
  const groups = groupChanges(prs, issueLabels);
  const notes = renderNotes({ version: 'v1.0.1', compareUrl: 'x' }, groups, 'es');
  assert.match(notes, /Add widget/);
  assert.match(notes, /#7/);
  assert.match(notes, /#3/);
});

// ── Smoke real: el script arranca y responde a --help sin crashear ──────────

test('smoke: node generate-release-notes.mjs --help termina con código 0', () => {
  const res = spawnSync(process.execPath, ['scripts/generate-release-notes.mjs', '--help'], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  assert.equal(res.status, 0, `stderr: ${res.stderr}`);
  assert.match(res.stdout, /Uso: node scripts\/generate-release-notes\.mjs/);
});

test('smoke: node --check valida la sintaxis del script', () => {
  const res = spawnSync(process.execPath, ['--check', 'scripts/generate-release-notes.mjs'], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  });
  assert.equal(res.status, 0, `stderr: ${res.stderr}`);
});

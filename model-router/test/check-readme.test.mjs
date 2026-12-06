// Regression gate for #76: the README figures must stay derived from
// meta.counts in model-router/data/models-enriched.json. If a weekly refresh
// changes the snapshot, `node --test` fails here until the README block is
// regenerated with `node scripts/check-readme.mjs --write`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  readCounts,
  buildCountsBlock,
  applyCountsBlock,
  checkReadme,
} from '../../scripts/check-readme.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');
const counts = readCounts();

test('README figures match meta.counts (drift gate)', () => {
  assert.deepEqual(checkReadme(readme, counts), []);
});

test('buildCountsBlock renders every meta.counts value', () => {
  const block = buildCountsBlock(counts);
  assert.ok(block.includes(`${counts.models} modelos`));
  assert.ok(block.includes(`${counts.withVendor} con fabricante`));
  assert.ok(block.includes(`${counts.withCost} con precio`));
  assert.ok(block.includes(`${counts.withBenchmarks} con benchmarks`));
  assert.ok(block.includes(`${counts.withSpeed} con velocidad`));
});

test('checkReadme flags drift between the block and meta.counts', () => {
  const drifted = { ...counts, withSpeed: counts.withSpeed + 1 };
  const problems = checkReadme(readme, drifted);
  assert.ok(problems.length > 0, 'expected a drift problem for withSpeed');
  assert.ok(problems.some((p) => p.includes('Bloque generado drift')));
});

test('checkReadme flags drift in derived references outside the block', () => {
  const drifted = readme.replace('los 70 modelos medidos', 'los 71 modelos medidos');
  assert.notEqual(drifted, readme, 'fixture mutation must change the README text');
  const problems = checkReadme(drifted, counts);
  assert.ok(problems.some((p) => p.includes('modelos medidos')));
});

test('applyCountsBlock regenerates the current block idempotently', () => {
  // applyCountsBlock normalizes CRLF to LF (Windows checkouts), so compare
  // against the LF-normalized README; a no-op on LF checkouts.
  assert.equal(applyCountsBlock(readme, counts), readme.replace(/\r\n/g, '\n'));
});

test('checkReadme tolerates CRLF line endings (Windows checkouts)', () => {
  // Normalize first: on Windows checkouts the README may already contain CRLF,
  // and a bare \n→\r\n replace would produce \r\r\n.
  const crlf = readme.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  assert.ok(crlf.includes('\r\n'), 'fixture must contain CRLF');
  assert.deepEqual(checkReadme(crlf, counts), []);
});

test('readCounts rejects data without integer meta.counts', () => {
  assert.throws(() => readCounts(resolve(repoRoot, 'model-router/data/manifest.json')), /meta\.counts/);
});

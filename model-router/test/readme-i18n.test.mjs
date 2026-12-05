// Regression gate for #231: README.md (ES) and README.en.md (EN) must stay in
// parity — the same generated model-count block driven by meta.counts, the same
// mapped `##` section structure, and the language switcher link in both files.
// Every test below mutates a copy, so the gate is proven to fail on drift.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readCounts,
} from '../../scripts/check-readme.mjs';
import {
  README_ES_PATH,
  README_EN_PATH,
  LANG_LINK,
  SECTION_MAP,
  readReadme,
  buildCountsBlockEn,
  applyCountsBlockEn,
  headingsOf,
  checkParity,
  checkCounters,
  checkSections,
  checkLangLink,
} from '../../scripts/check-readme-i18n.mjs';

const counts = readCounts();
const es = readReadme(README_ES_PATH);
const en = readReadme(README_EN_PATH);

test('README ES/EN parity is green (issue #231)', () => {
  assert.deepEqual(checkParity(es, en, counts), []);
});

test('buildCountsBlockEn renders every meta.counts value', () => {
  const block = buildCountsBlockEn(counts);
  assert.ok(block.includes(`${counts.models} models`));
  assert.ok(block.includes(`${counts.withVendor} with vendor`));
  assert.ok(block.includes(`${counts.withCost} with price`));
  assert.ok(block.includes(`${counts.withBenchmarks} with benchmarks`));
  assert.ok(block.includes(`${counts.withSpeed} with speed`));
  // Same managed-block markers as the Spanish gate, so one flow drives both.
  assert.ok(block.startsWith('<!-- model-counts:start -->'));
  assert.ok(block.trimEnd().endsWith('<!-- model-counts:end -->'));
});

test('applyCountsBlockEn is idempotent on the current English README', () => {
  assert.equal(applyCountsBlockEn(en, counts), en);
});

test('checkCounters fails when the English counter block drifts', () => {
  // Rewrite only the managed block with stale numbers, as a hand-edited README would.
  const drifted = applyCountsBlockEn(en, { ...counts, withCost: counts.withCost - 10 });
  assert.notEqual(drifted, en, 'fixture mutation must change the English README');
  const problems = checkCounters(es, drifted, counts);
  assert.ok(problems.some((p) => p.includes('README.en.md') && p.includes('drift')));
});

test('checkCounters fails when an English derived figure drifts', () => {
  const drifted = en.replace('the 70 measured models', 'the 71 measured models');
  assert.notEqual(drifted, en, 'fixture mutation must change the English README');
  const problems = checkCounters(es, drifted, counts);
  assert.ok(problems.some((p) => p.includes('measured models')));
});

test('checkCounters still reports Spanish drift through check-readme.mjs', () => {
  const driftedEs = es.replace(`${counts.models} modelos`, `${counts.models + 1} modelos`);
  assert.notEqual(driftedEs, es, 'fixture mutation must change the Spanish README');
  const problems = checkCounters(driftedEs, en, counts);
  assert.ok(problems.some((p) => p.startsWith('README.md (ES)')));
});

test('checkSections fails when a section is dropped from the English README', () => {
  const dropped = en.replace(/^## Notes$/m, '');
  assert.notEqual(dropped, en, 'fixture mutation must remove the section heading');
  const problems = checkSections(es, dropped);
  assert.ok(problems.some((p) => p.includes('Paridad de secciones roto')));
});

test('checkSections fails when a heading breaks the ES/EN mapping', () => {
  const renamed = en.replace("## What's included", '## Included');
  assert.notEqual(renamed, en, 'fixture mutation must rename the section heading');
  const problems = checkSections(es, renamed);
  assert.ok(problems.some((p) => p.includes('README.en.md sección 1')));
});

test('checkSections fails when a section is added to the Spanish README only', () => {
  const grown = es.replace('\n## Notas\n', '\n## Notas\n\n## Sección nueva\n');
  assert.notEqual(grown, es, 'fixture mutation must add a Spanish section');
  const problems = checkSections(grown, en);
  assert.ok(problems.length > 0);
});

test('checkLangLink fails when either language loses the switcher link', () => {
  assert.deepEqual(checkLangLink(es, en), []);
  assert.ok(checkLangLink(es.replace(LANG_LINK, ''), en).some((p) => p.includes('README.md')));
  assert.ok(checkLangLink(es, en.replace(LANG_LINK, '')).some((p) => p.includes('README.en.md')));
});

test('section map covers both READMEs with identical structure', () => {
  const esSections = headingsOf(es, 2);
  const enSections = headingsOf(en, 2);
  assert.equal(esSections.length, SECTION_MAP.length);
  assert.deepEqual(esSections, SECTION_MAP.map(([spanish]) => spanish));
  assert.deepEqual(enSections, SECTION_MAP.map(([, english]) => english));
});

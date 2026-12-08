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
  extractNpmRunCommands,
  readScriptNames,
  checkCommands,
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

test('checkSections fails when a mapped pair is missing from both READMEs', () => {
  const esBoth = es.replace(/^## Notas$/m, '');
  const enBoth = en.replace(/^## Notes$/m, '');
  assert.notEqual(esBoth, es, 'fixture mutation must remove the ES heading');
  assert.notEqual(enBoth, en, 'fixture mutation must remove the EN heading');
  const problems = checkSections(esBoth, enBoth);
  assert.ok(problems.some((p) => p.includes('faltan en ambos READMEs') && p.includes('Notas')));
});

test('checkSections fails when SECTION_MAP is not injective', () => {
  SECTION_MAP['Pruebas'] = 'Usage';
  try {
    const problems = checkSections(es, en);
    assert.ok(problems.some((p) => p.includes('inyectivo')));
  } finally {
    delete SECTION_MAP['Pruebas'];
  }
});

test('checkSections fails when a heading breaks the ES/EN mapping', () => {
  const renamed = en.replace("## What's included", '## Included');
  assert.notEqual(renamed, en, 'fixture mutation must rename the section heading');
  const problems = checkSections(es, renamed);
  assert.ok(problems.some((p) => p.includes('README.en.md') && p.includes('Included') && p.includes('SECTION_MAP')));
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
  const spanish = Object.keys(SECTION_MAP);
  const english = Object.values(SECTION_MAP);
  assert.equal(esSections.length, spanish.length);
  // Name-based map (issue #250): compare as sets, order is irrelevant.
  assert.deepEqual([...esSections].sort(), [...spanish].sort());
  assert.deepEqual([...enSections].sort(), [...english].sort());
});

// Issue #712: cited `npm run X` commands must exist in package.json and both
// READMEs must cite the same set.

test('extractNpmRunCommands collects cited script names, deduplicated (issue #712)', () => {
  const text = [
    'Run `npm run lint` first.',
    '| `npm run check:readme:i18n` | parity |',
    '`npm run lint` again, and `npm run profile:startup:gate` too.',
    'Bare `npm run` without a name is not a command citation.',
  ].join('\n');
  const cmds = extractNpmRunCommands(text);
  assert.deepEqual([...cmds].sort(), ['check:readme:i18n', 'lint', 'profile:startup:gate']);
});

test('checkCommands fails when a README cites a script missing from package.json (issue #712)', () => {
  const problems = checkCommands('`npm run lint` y `npm run fantasma`.', 'Lint and `npm run ghost-script`.', new Set(['lint']));
  assert.ok(problems.some((p) => p.includes('README.md') && p.includes('fantasma') && p.includes('no existe')));
  assert.ok(problems.some((p) => p.includes('README.en.md') && p.includes('ghost-script') && p.includes('no existe')));
});

test('checkCommands fails when the cited command sets differ between languages (issue #712)', () => {
  const scripts = new Set(['lint', 'test', 'solo-es']);
  const problems = checkCommands('`npm run lint` y `npm run solo-es`.', 'Lint and `npm run test`.', scripts);
  assert.ok(problems.some((p) => p.includes('solo-es') && p.includes('pero no en README.en.md')));
  assert.ok(problems.some((p) => p.includes('«npm run test»') && p.includes('pero no en README.md')));
});

test('checkCommands is green on the real READMEs against package.json (issue #712)', () => {
  assert.deepEqual(checkCommands(es, en, readScriptNames()), []);
});

test('checkSections stays green when both READMEs reorder sections coherently (issue #250)', () => {
  const swapBlocks = (text, headingA, headingB) => {
    const starts = [...text.matchAll(/^## /gm)].map((m) => m.index);
    const blocks = starts.map((s, i) => text.slice(s, i + 1 < starts.length ? starts[i + 1] : text.length));
    const iA = blocks.findIndex((b) => b.startsWith(`## ${headingA}\n`));
    const iB = blocks.findIndex((b) => b.startsWith(`## ${headingB}\n`));
    assert.notEqual(iA, -1, `fixture must find section «${headingA}»`);
    assert.notEqual(iB, -1, `fixture must find section «${headingB}»`);
    [blocks[iA], blocks[iB]] = [blocks[iB], blocks[iA]];
    const prefix = text.slice(0, starts[0]);
    return prefix + blocks.join('');
  };
  const reorderedEs = swapBlocks(es, 'Instalación', 'Uso');
  const reorderedEn = swapBlocks(en, 'Installation', 'Usage');
  assert.notEqual(reorderedEs, es, 'fixture mutation must reorder the Spanish sections');
  assert.notEqual(reorderedEn, en, 'fixture mutation must reorder the English sections');
  // Positional mapping would fail here; name-based mapping must stay green.
  assert.deepEqual(checkSections(reorderedEs, reorderedEn), []);
});

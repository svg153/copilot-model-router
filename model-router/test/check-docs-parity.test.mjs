// Issue #939: tests for the ES/EN docs section-parity gate.
//
// Unit tests cover the pure functions (heading extraction, pairing rule,
// per-doc check) with fixtures, and one repo-level test proves the gate is
// green against the real bilingual docs — so a future unpaired heading fails
// here before it fails CI.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    BILINGUAL_DOCS,
    MAX_PAIRING_LEVEL,
    stripFencedCodeBlocks,
    headingsOf,
    isPairedHeading,
    checkDocParity,
    checkDocsParity,
} from '../../scripts/check-docs-parity.mjs';

const PAIRED_DOC = [
    '# Architecture / Arquitectura',
    '',
    '## Overview / Visión general',
    '',
    'EN body text.',
    '',
    'ES: cuerpo en español.',
    '',
    '## Commands / Comandos',
    '',
    '```bash',
    '# this comment inside a fence is not a heading',
    'npm run docs:parity',
    '```',
].join('\n');

test('isPairedHeading accepts "EN / ES" pairs', () => {
    assert.equal(isPairedHeading('Overview / Visión general'), true);
    assert.equal(isPairedHeading('2. Auto / Auto'), true);
});

test('isPairedHeading tolerates internal slashes in one language side', () => {
    assert.equal(
        isPairedHeading('History and metrics durability (issues #821 / #898) / Durabilidad del historial y las métricas'),
        true
    );
});

test('isPairedHeading rejects single-language headings', () => {
    assert.equal(isPairedHeading('How the panel follows the VS Code theme'), false);
    assert.equal(isPairedHeading('Overview / '), false);
    assert.equal(isPairedHeading(' / Visión general'), false);
});

test('headingsOf keeps document order and skips fenced code blocks', () => {
    const headings = headingsOf(PAIRED_DOC);
    assert.deepEqual(headings.map((h) => h.text), [
        'Architecture / Arquitectura',
        'Overview / Visión general',
        'Commands / Comandos',
    ]);
    assert.deepEqual(headings.map((h) => h.level), [1, 2, 2]);
});

test('headingsOf ignores headings deeper than maxLevel by default', () => {
    const doc = '## A / B\n\n### C / D\n';
    assert.deepEqual(headingsOf(doc).map((h) => h.text), ['A / B']);
    assert.equal(MAX_PAIRING_LEVEL, 2);
});

test('stripFencedCodeBlocks blanks both ``` and ~~~ fences', () => {
    const doc = 'before\n~~~\n# not a heading\n~~~\nafter\n```py\n# nope\n```\nkept';
    const lines = stripFencedCodeBlocks(doc).split('\n');
    assert.deepEqual(lines, ['before', '', '', '', 'after', '', '', '', 'kept']);
});

test('checkDocParity is green for a fully paired doc', () => {
    assert.deepEqual(checkDocParity('docs/example.md', PAIRED_DOC), []);
});

test('checkDocParity flags an unpaired heading with path and fix hint', () => {
    const doc = '# A / B\n\n## Only English here\n';
    const problems = checkDocParity('docs/example.md', doc);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /docs\/example\.md/);
    assert.match(problems[0], /Only English here/);
    assert.match(problems[0], /#939/);
});

test('BILINGUAL_DOCS lists the thematic bilingual docs and nothing else', () => {
    assert.ok(BILINGUAL_DOCS.includes('docs/architecture.md'));
    assert.ok(BILINGUAL_DOCS.includes('docs/architecture/server.md'));
    // ES-only docs must stay out of the manifest (README parity lives in
    // check-readme-i18n.mjs, #231).
    assert.ok(!BILINGUAL_DOCS.includes('docs/repo-hygiene.md'));
    assert.ok(!BILINGUAL_DOCS.includes('docs/a11y-audit-r36.md'));
});

test('the real bilingual docs pass the parity gate', () => {
    assert.deepEqual(checkDocsParity(), []);
});

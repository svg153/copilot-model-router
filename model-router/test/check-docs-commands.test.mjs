// Issue #818: tests for the extended docs-commands gate.
//
// Covers the two new validations: (a) every package.json script appears in a
// README command-table row (or is whitelisted) and (b) the declared e2e:all
// composition matches package.json. Negative tests prove the gate fails on
// drift instead of silently passing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    checkScriptsDocumented,
    checkE2eAllComposition,
    parseComposition,
    AUX_SCRIPT_WHITELIST,
    readPackageScripts,
    readReadmeTexts,
} from '../../scripts/check-docs-commands.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const README_TABLE = [
    '| `npm run lint` | Lint. |',
    '| `npm run e2e` | E2E. |',
    '| `npm run e2e:all` | Suite completa: `smoke` + `e2e` + `e2e:errors` + `e2e:renderer`. |',
    '| `npm test` | Unit tests. |',
].join('\n');

const SCRIPTS = {
    lint: 'eslint .',
    test: 'node scripts/run-tests.mjs',
    e2e: 'node scripts/e2e.mjs',
    'e2e:all': 'npm run smoke && npm run e2e && npm run e2e:errors && npm run e2e:renderer',
};

test('parseComposition extracts the npm run chain in order', () => {
    assert.deepEqual(parseComposition(SCRIPTS['e2e:all']),
        ['smoke', 'e2e', 'e2e:errors', 'e2e:renderer']);
    assert.deepEqual(parseComposition('node scripts/run-tests.mjs'), []);
});

test('checkScriptsDocumented is green when every script has a table row', () => {
    const problems = checkScriptsDocumented(SCRIPTS, [README_TABLE]);
    assert.deepEqual(problems, []);
});

test('checkScriptsDocumented flags a script missing from every README table', () => {
    const problems = checkScriptsDocumented(
        { ...SCRIPTS, 'bench:server': 'node scripts/bench-server.mjs' },
        [README_TABLE]
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0], /bench:server/);
    assert.match(problems[0], /AUX_SCRIPT_WHITELIST/);
});

test('checkScriptsDocumented does not accept a mention outside a table row', () => {
    const proseOnly = 'Usamos `npm run bench:server` en CI, pero la tabla no lo lista.';
    const problems = checkScriptsDocumented(
        { 'bench:server': 'node scripts/bench-server.mjs' },
        [proseOnly]
    );
    assert.equal(problems.length, 1);
});

test('checkScriptsDocumented honors an explicit auxiliary whitelist', () => {
    const problems = checkScriptsDocumented(
        { 'bench:server': 'node scripts/bench-server.mjs' },
        [README_TABLE],
        new Set(['bench:server'])
    );
    assert.deepEqual(problems, []);
});

test('checkE2eAllComposition is green when the README row matches package.json', () => {
    assert.deepEqual(checkE2eAllComposition(SCRIPTS, [README_TABLE]), []);
});

test('checkE2eAllComposition flags a stale composition row', () => {
    const stale = '| `npm run e2e:all` | Suite: `smoke` + `e2e` (falta el resto). |';
    const problems = checkE2eAllComposition(SCRIPTS, [stale]);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /e2e:all/);
});

test('checkE2eAllComposition flags tokens out of order', () => {
    const swapped = '| `npm run e2e:all` | `e2e:errors` + `smoke` + `e2e` + `e2e:renderer`. |';
    assert.equal(checkE2eAllComposition(SCRIPTS, [swapped]).length, 1);
});

test('real repo state is green: scripts documented and e2e:all in sync', () => {
    const scripts = readPackageScripts(repoRoot);
    const readmeTexts = readReadmeTexts(repoRoot);
    assert.deepEqual(checkScriptsDocumented(scripts, readmeTexts, AUX_SCRIPT_WHITELIST), []);
    assert.deepEqual(checkE2eAllComposition(scripts, readmeTexts), []);
    // Every whitelisted auxiliary script must still exist in package.json,
    // so the whitelist cannot silently outlive a removed script.
    for (const name of AUX_SCRIPT_WHITELIST) {
        assert.ok(typeof scripts[name] === 'string', `whitelisted script ${name} no existe en package.json`);
    }
    // Sanity: package.json actually declares what we validate.
    assert.ok(typeof scripts['e2e:all'] === 'string');
});

test('shipped README files parse as expected table sources', () => {
    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
    assert.match(readme, /\| `npm run check:docs:commands` \|/);
    const readmeEn = readFileSync(join(repoRoot, 'README.en.md'), 'utf8');
    assert.match(readmeEn, /\| `npm run check:docs:commands` \|/);
});

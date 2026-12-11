// Guard #734: the package.json "test" script must pass a quoted glob
// (e.g. "model-router/test/**/*.test.mjs") to `--test`, never a bare
// directory. Node 22 (GitHub Actions runners) treats a bare directory as a
// single file and fails with "Cannot find module .../model-router/test";
// Node 26 tolerates it, so the bug is invisible locally and only breaks CI.
//
// The assertion is pattern-based, not an exact-string match: any target
// token after `--test` must contain a `*.test.mjs` glob, and no target token
// may be a bare directory (ends with `/` without a glob metacharacter).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const GLOB_RE = /[*?[\]{}]/;

/**
 * Extract the target tokens that follow `--test` in an npm script command.
 * Quote characters are stripped, so a quoted glob and an unquoted token are
 * compared on equal footing.
 */
export function extractTestTargets(command) {
    const tokens = command
        .trim()
        .split(/\s+/)
        .map((t) => t.replace(/^["']|["']$/g, ''));
    const targets = [];
    let afterFlag = false;
    for (const tok of tokens) {
        if (afterFlag) {
            if (tok.startsWith('-')) {
                // Node flags before the first target (e.g.
                // --experimental-test-coverage) are skipped; a flag after a
                // target ends the target list.
                if (targets.length > 0) break;
                continue;
            }
            targets.push(tok);
            continue;
        }
        if (tok === '--test') afterFlag = true;
    }
    return targets;
}

/**
 * Validate a command's `--test` targets against the #734 pattern.
 * Returns a list of human-readable problems ([] when the pattern holds).
 */
export function checkTestTargets(command) {
    const problems = [];
    const targets = extractTestTargets(command);
    if (targets.length === 0) {
        problems.push('no target found after --test');
    }
    for (const target of targets) {
        if (!target.includes('*.test.mjs')) {
            problems.push(`test target "${target}" is not a *.test.mjs glob`);
        }
        if (target.endsWith('/') && !GLOB_RE.test(target)) {
            problems.push(`test target "${target}" is a bare directory`);
        }
    }
    return problems;
}

// ---- 1. The real package.json passes the guard ------------------------------
test('package.json "test" script uses a quoted *.test.mjs glob, not a bare directory', async () => {
    const pkg = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));
    const command = pkg.scripts?.test ?? '';
    const problems = checkTestTargets(command);
    assert.deepEqual(problems, [], `bad --test target(s): ${problems.join('; ')}`);
    // The glob must be quoted so the shell/runner passes it verbatim. Node
    // flags may sit between `--test` and the glob (e.g. the skip-summary
    // reporter flags added by issue #978), so only the ordering is pinned.
    assert.match(command, /--test\b[^"]*"[^"]*\*\.test\.mjs[^"]*"/);
});

// ---- 2. A bare-directory regression makes the guard fail ---------------------
test('checkTestTargets flags the #734 bare-directory form', () => {
    const problems = checkTestTargets('node scripts/run-tests.mjs --test model-router/test/');
    assert.ok(
        problems.some((p) => /bare directory/.test(p)),
        `expected a bare-directory problem, got: ${problems.join('; ')}`
    );
    assert.ok(
        problems.some((p) => /not a \*\.test\.mjs glob/.test(p)),
        `expected a missing-glob problem, got: ${problems.join('; ')}`
    );
});

// ---- 3. A non-glob file list also fails (pattern, not just directories) ------
test('checkTestTargets flags a *.mjs path without the *.test.mjs glob', () => {
    const problems = checkTestTargets(
        'node scripts/run-tests.mjs --test model-router/test/run-tests.mjs'
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0], /not a \*\.test\.mjs glob/);
});

// ---- 4. Correct forms pass ---------------------------------------------------
test('checkTestTargets accepts quoted globs and multiple glob targets', () => {
    assert.deepEqual(
        checkTestTargets('node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"'),
        []
    );
    assert.deepEqual(
        checkTestTargets(
            'node scripts/run-tests.mjs --test --experimental-test-coverage "a/**/*.test.mjs" "b/**/*.test.mjs"'
        ),
        []
    );
    assert.deepEqual(extractTestTargets('eslint .'), []);
});

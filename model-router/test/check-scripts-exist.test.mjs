// Guard #398: every file referenced by a package.json script must exist in
// the repo. Regression class from #389: a script entry pointing at a missing
// file passed unit tests but broke CI/e2e jobs that ran the npm script.
//
// Every LITERAL file token passed to `node` is validated (not just the
// first one: a script may reference several files). Globs are not
// expanded/validated, directories end the scan, and flags (`node --test`,
// `--experimental-*`, `--check`) are skipped to avoid false positives with
// inline `node --test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Extensions that mark a token as a literal JS file reference.
const FILE_RE = /\.(?:mjs|cjs|js|mts|cts|ts)$/;
// Glob metacharacters: a token containing one is a pattern, not a file.
const GLOB_RE = /[*?[\]{}]/;

/**
 * Extract every literal file reference passed directly to `node` in an npm
 * script command. Collects all file tokens (a script may reference several),
 * skipping flags and ignoring globbed paths. Returns [] for commands with no
 * `node` invocation, flags-only invocations, or when a directory/non-file
 * argument ends the scan.
 */
export function extractNodeFileRefs(command) {
    const tokens = command
        .trim()
        .split(/\s+/)
        .map((t) => t.replace(/^["']|["']$/g, ''));
    const refs = [];
    for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i] !== 'node') continue;
        for (let j = i + 1; j < tokens.length; j += 1) {
            const tok = tokens[j];
            if (tok.startsWith('-')) continue; // --test, --experimental-*, --check, …
            if (!FILE_RE.test(tok)) break; // directory or non-file argument: stop
            if (GLOB_RE.test(tok)) break; // glob pattern: not a literal path
            refs.push(tok);
            // No break: keep scanning so multi-file scripts are fully checked.
        }
    }
    return refs;
}

/**
 * Validate that every literal file reference in scripts.* exists under root.
 * Returns a list of human-readable problems ([] when everything resolves).
 */
export function checkScripts(scripts, root) {
    const problems = [];
    for (const [name, cmd] of Object.entries(scripts ?? {})) {
        for (const ref of extractNodeFileRefs(cmd)) {
            const full = resolve(root, ref);
            if (!existsSync(full)) {
                problems.push(`${name}: the referenced file "${ref}" does not exist`);
            }
        }
    }
    return problems;
}

// ---- 1. The real package.json passes the guard ------------------------------
// The regression gate itself: if a script entry points at a missing file
// (the #389 class of bug), `npm test` fails here instead of CI.
test('every file referenced by package.json scripts exists (drift gate)', async () => {
    const pkg = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));
    const problems = checkScripts(pkg.scripts, repoRoot);
    assert.deepEqual(problems, [], `broken script file references: ${problems.join('; ')}`);
});

// ---- 2. A broken reference makes the guard fail ------------------------------
// Unit proof (issue acceptance): a script pointing at a nonexistent file is
// flagged, so a #389-style regression cannot slip through silently.
test('checkScripts flags a script whose file does not exist', () => {
    const problems = checkScripts({ 'broken:script': 'node scripts/does-not-exist.mjs' }, repoRoot);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /broken:script/);
    assert.match(problems[0], /does-not-exist\.mjs/);
});

// ---- 2b. Multi-file scripts: EVERY literal file is validated (#413) ---------
// A script referencing two files where the second one is missing must fail.
test('checkScripts flags the missing file when a script references two files', () => {
    const problems = checkScripts(
        { 'multi:file': 'node scripts/update-goldens.mjs scripts/does-not-exist-either.mjs' },
        repoRoot
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0], /multi:file/);
    assert.match(problems[0], /does-not-exist-either\.mjs/);
    assert.doesNotMatch(problems[0], /update-goldens/);
});

// ---- 3. Flags and directories are ignored (no false positives) --------------
test('extractNodeFileRefs ignores flags, inline --test and directory args', () => {
    assert.deepEqual(extractNodeFileRefs('node --test model-router/test/'), []);
    assert.deepEqual(
        extractNodeFileRefs('node --test --experimental-test-coverage model-router/test/'),
        []
    );
    assert.deepEqual(extractNodeFileRefs('eslint . --max-warnings 0'), []);
    // Trailing flags after the file are handled; the file itself is found.
    assert.deepEqual(
        extractNodeFileRefs('node scripts/update-goldens.mjs --check'),
        ['scripts/update-goldens.mjs']
    );
    // Multi-file scripts collect every literal file, not just the first.
    assert.deepEqual(
        extractNodeFileRefs('node scripts/a.mjs scripts/b.js --flag scripts/c.cjs'),
        ['scripts/a.mjs', 'scripts/b.js', 'scripts/c.cjs']
    );
    // Globbed tokens never validate as literal paths.
    assert.deepEqual(extractNodeFileRefs('node scripts/*.mjs'), []);
});

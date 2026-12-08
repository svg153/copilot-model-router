// Issue #788: wiring tests for the opt-in pre-push gate.
//
// Verifies the npm scripts (`check:prepush`, `hooks`), the installer
// (scripts/install-hooks.mjs, simulated against a throwaway git repo) and the
// versioned `.githooks/pre-push` hook. Nothing here may push or touch the
// real repository configuration.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { installHooks, HOOKS_PATH } from '../../scripts/install-hooks.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

/** Read a git config value inside `cwd` (empty string when unset). */
function gitConfigGet(cwd, key) {
    const res = spawnSync('git', ['config', '--get', key], { cwd, encoding: 'utf8' });
    return res.status === 0 ? res.stdout.trim() : '';
}

test('package.json declares check:prepush as a fast offline gate', () => {
    const cmd = pkg.scripts['check:prepush'];
    assert.ok(cmd, 'check:prepush script missing');
    // The spec (issue #788): lint + docs commands + both README checks...
    assert.match(cmd, /npm run lint/);
    assert.match(cmd, /check-docs-commands\.mjs/);
    assert.match(cmd, /npm run check:readme\b/);
    assert.match(cmd, /npm run check:readme:i18n/);
    // ...and never the full test suite.
    assert.doesNotMatch(cmd, /run-tests\.mjs|npm test|e2e/);
});

test('package.json declares hooks pointing at scripts/install-hooks.mjs', () => {
    const cmd = pkg.scripts.hooks;
    assert.ok(cmd, 'hooks script missing');
    assert.match(cmd, /node scripts\/install-hooks\.mjs/);
    assert.ok(existsSync(join(repoRoot, 'scripts', 'install-hooks.mjs')));
});

test('.githooks/pre-push is a POSIX sh hook that runs check:prepush and blocks on failure', () => {
    const hookPath = join(repoRoot, HOOKS_PATH, 'pre-push');
    assert.ok(existsSync(hookPath), '.githooks/pre-push missing');
    const hook = readFileSync(hookPath, 'utf8');
    assert.ok(hook.startsWith('#!/bin/sh'), 'hook must start with a POSIX sh shebang');
    assert.match(hook, /npm run check:prepush/, 'hook must run npm run check:prepush');
    assert.match(hook, /exit 1/, 'hook must block the push on failure');
});

test('installHooks sets core.hooksPath in a simulated repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'i788-hooks-'));
    try {
        assert.equal(spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' }).status, 0);
        assert.equal(gitConfigGet(dir, 'core.hooksPath'), '', 'precondition: hooksPath unset');

        // The hook file must live inside the simulated repo for the installer
        // to accept it.
        const hooksDir = join(dir, HOOKS_PATH);
        mkdirSync(hooksDir, { recursive: true });
        writeFileSync(join(hooksDir, 'pre-push'), '#!/bin/sh\nexit 0\n', 'utf8');

        const result = installHooks(dir);
        assert.equal(result.ok, true, `installer failed: ${result.message}`);
        assert.equal(gitConfigGet(dir, 'core.hooksPath'), HOOKS_PATH);

        // Failure path: no pre-push hook -> installer refuses.
        rmSync(join(hooksDir, 'pre-push'));
        const missing = installHooks(dir);
        assert.equal(missing.ok, false);
        assert.match(missing.message, /pre-push/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

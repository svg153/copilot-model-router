// Issue #936: tests for the commit-message guard (scripts/check-commit-msg.mjs
// + the versioned .githooks/commit-msg hook). Mirrors the throwaway-file style
// of install-hooks.test.mjs; nothing here touches the real repository config.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { validateCommitMessage } from '../../scripts/check-commit-msg.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hookPath = join(repoRoot, '.githooks', 'commit-msg');

test('validateCommitMessage allows a clean conventional commit', () => {
    const msg = [
        'feat(routing): add latency probe for catalog comparador',
        '',
        'Closes #919',
        '',
        'Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>',
        '',
    ].join('\n');
    assert.deepEqual(validateCommitMessage(msg), []);
});

test('validateCommitMessage blocks GitHub tokens', () => {
    const msg = 'fix: update token ghp_' + 'A'.repeat(36) + ' in notes';
    const problems = validateCommitMessage(msg);
    assert.ok(problems.some((p) => p.includes('ghp_')));
});

test('validateCommitMessage blocks fine-grained, AWS, Anthropic and Slack tokens', () => {
    assert.ok(validateCommitMessage('github_pat_' + 'a1'.repeat(20)).length > 0);
    assert.ok(validateCommitMessage('key AKIA' + 'ABCDEFGHIJKLMNOP').length > 0);
    assert.ok(validateCommitMessage('sk-ant-' + 'x'.repeat(30)).length > 0);
    assert.ok(validateCommitMessage('xoxb-1234567890-abcdef').length > 0);
    assert.ok(validateCommitMessage('-----BEGIN OPENSSH PRIVATE KEY-----').length > 0);
});

test('validateCommitMessage blocks the r11-review contamination trailers', () => {
    const contaminated = [
        'chore: replay round 11',
        '',
        'Co-authored-by: r11-review <review@local>',
        '',
    ].join('\n');
    const problems = validateCommitMessage(contaminated);
    assert.ok(problems.some((p) => p.includes('review@local')));
    assert.ok(problems.some((p) => p.includes('r<N>-review')));

    // Signed-off-by and Author variants too.
    assert.ok(validateCommitMessage('Signed-off-by: r12-review <review@local>').length > 0);
    assert.ok(validateCommitMessage('Author: r13-review <r13-review@local>').length > 0);
});

test('validateCommitMessage ignores git comment lines', () => {
    const msg = ['# please enter the commit message', 'fix: real change', ''].join('\n');
    assert.deepEqual(validateCommitMessage(msg), []);
});

test('validateCommitMessage deduplicates identical problems', () => {
    const token = 'ghp_' + 'B'.repeat(36);
    const msg = `${token}\n${token}\n${token}`;
    assert.equal(validateCommitMessage(msg).length, 1);
});

test('.githooks/commit-msg exists and delegates to the guard script', () => {
    assert.ok(existsSync(hookPath), 'commit-msg hook missing');
    const src = readFileSync(hookPath, 'utf8');
    assert.match(src, /check-commit-msg\.mjs/);
    assert.match(src, /\$1/);
});

test('hook rejects a contaminated message and accepts a clean one (CLI)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'commit-msg-'));
    try {
        const script = join(repoRoot, 'scripts', 'check-commit-msg.mjs');

        const bad = join(dir, 'bad.txt');
        writeFileSync(bad, 'chore: x\n\nCo-authored-by: r11-review <review@local>\n', 'utf8');
        const badRes = spawnSync('node', [script, bad], { encoding: 'utf8' });
        assert.equal(badRes.status, 1);
        assert.match(badRes.stderr, /commit-msg rechazado/);

        const secret = join(dir, 'secret.txt');
        writeFileSync(secret, 'fix: leaked ghp_' + 'C'.repeat(36) + '\n', 'utf8');
        assert.equal(spawnSync('node', [script, secret], { encoding: 'utf8' }).status, 1);

        const good = join(dir, 'good.txt');
        writeFileSync(good, 'docs: agents guide\n\nCloses #936\n', 'utf8');
        assert.equal(spawnSync('node', [script, good], { encoding: 'utf8' }).status, 0);

        const missing = join(dir, 'nope.txt');
        assert.equal(spawnSync('node', [script, missing], { encoding: 'utf8' }).status, 2);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

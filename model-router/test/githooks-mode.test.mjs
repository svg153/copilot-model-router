// Issue #957: parity test for the executable bit of the versioned git hooks.
// Git silently skips hooks without the executable bit on Unix when
// core.hooksPath points at .githooks/, so both hooks must be stored with
// mode 100755. The check reads the git index mode (`git ls-files -s`)
// instead of the filesystem, so it is cross-platform and works on fresh
// clones where NTFS cannot represent the bit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function gitLsFilesMode(relPath) {
    const result = spawnSync('git', ['ls-files', '-s', '--', relPath], {
        cwd: repoRoot,
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, `git ls-files failed for ${relPath}: ${result.stderr}`);
    const line = result.stdout.trim();
    assert.ok(line.length > 0, `git ls-files returned no entry for ${relPath}`);
    // Format: "<mode> <blob> <stage>\t<path>"
    return line.split(/\s+/)[0];
}

test('.githooks/commit-msg is stored executable (100755)', () => {
    assert.equal(gitLsFilesMode('.githooks/commit-msg'), '100755');
});

test('.githooks/pre-push is stored executable (100755)', () => {
    assert.equal(gitLsFilesMode('.githooks/pre-push'), '100755');
});

test('no file under .githooks/ loses the executable bit', () => {
    const result = spawnSync('git', ['ls-files', '-s', '--', '.githooks'], {
        cwd: repoRoot,
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, `git ls-files failed: ${result.stderr}`);
    const entries = result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    assert.ok(entries.length >= 2, 'expected at least the two known hooks');
    for (const entry of entries) {
        const [mode, , , path] = entry.split(/\s+/);
        assert.equal(mode, '100755', `hook ${path} is mode ${mode}, expected 100755`);
    }
});

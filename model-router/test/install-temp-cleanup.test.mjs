// Issue #958: install.ps1 must clean up its %TEMP% download directory on
// EVERY exit path — success, network failure, checksum failure or cancel —
// not only on success. Before this fix the only Remove-Item of the temp dir
// ran at the very end of the script, so any throw left residue in %TEMP%.
//
// Two layers of coverage:
//  1. Static structure checks on install.ps1 (always run, no pwsh needed):
//     a top-level try/finally wraps the install flow and its finally block
//     removes only $downloadTempDir (never %TEMP% itself).
//  2. Behavioral check (skipped without pwsh, like install-backup-restore):
//     a simulated download failure (-FromRelease against a nonexistent
//     repo/version, so the download 404s) must leave no leftover
//     "model-router-install-*" directory in the system temp folder.
//
// The real installer is never pointed at the user's COPILOT_HOME: every run
// targets a throwaway directory created by the test.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './suite-helpers.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const installScript = join(repoRoot, 'install.ps1');

// Upper bound for one install run; a hung network call must not hang the suite.
const INSTALL_TIMEOUT_MS = 120000;

/**
 * Probe pwsh (PowerShell 7) availability once; the behavioral test skips when
 * it is missing, mirroring install-backup-restore.test.mjs.
 *
 * @returns {boolean} true when pwsh runs and exits cleanly.
 */
function detectPwsh() {
    try {
        const probe = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], {
            timeout: 20000,
            stdio: 'ignore',
        });
        return !probe.error && probe.status === 0;
    } catch {
        return false;
    }
}

const pwshAvailable = detectPwsh();
const skipReason = pwshAvailable ? false : 'pwsh (PowerShell 7) not available';

/** Names of leftover installer temp directories in the system temp folder. */
function installerTempDirs() {
    return readdirSync(tmpdir()).filter((name) => name.startsWith('model-router-install-'));
}

// ---- 1. Static structure: try/finally with scoped cleanup -------------------

test('install.ps1 wraps the install flow in a top-level try/finally', () => {
    const script = readFileSync(installScript, 'utf8');
    const tryIdx = script.indexOf('try {');
    const finallyIdx = script.search(/finally\s*{/);
    assert.notEqual(tryIdx, -1, 'install.ps1 must contain a try block');
    assert.notEqual(finallyIdx, -1, 'install.ps1 must contain a finally block');
    assert.ok(tryIdx < finallyIdx, 'finally must follow the try block');
    // The try must open before the -FromRelease download logic it protects.
    const fromReleaseIdx = script.indexOf('if ($FromRelease)');
    assert.notEqual(fromReleaseIdx, -1, 'install.ps1 lost its -FromRelease branch');
    assert.ok(tryIdx < fromReleaseIdx, 'try must wrap the -FromRelease download block');
});

test('install.ps1 finally block removes only $downloadTempDir', () => {
    const script = readFileSync(installScript, 'utf8');
    const finallyMatch = script.match(/finally\s*{[\s\S]*?\n}/);
    assert.ok(finallyMatch, 'install.ps1 must have a finally block');
    const finallyBlock = finallyMatch[0];
    assert.ok(
        /Remove-Item\s+-Recurse\s+-Force\s+-LiteralPath\s+\$downloadTempDir/.test(finallyBlock),
        'finally must remove $downloadTempDir with Remove-Item -Recurse -Force -LiteralPath'
    );
    // Scoped cleanup: never the whole %TEMP% folder or the temp path root.
    assert.ok(
        !/Remove-Item[^\n]*(GetTempPath|\$env:TEMP)/.test(script),
        'cleanup must never delete %TEMP% itself or its root path'
    );
});

test('install.ps1 no longer has a success-only trailing temp cleanup', () => {
    const script = readFileSync(installScript, 'utf8');
    // The old pattern cleaned the temp dir only when execution reached the end
    // of the script; it must be gone (the finally block is the only cleanup).
    const removals = script.match(/Remove-Item[^\n]*\$downloadTempDir/g) ?? [];
    assert.equal(removals.length, 1, 'exactly one $downloadTempDir removal should remain (in finally)');
});

// ---- 2. Behavioral: failed download leaves no %TEMP% residue ----------------

test('a simulated download failure leaves no model-router-install-* dir in %TEMP%', { skip: skipReason }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'mr958-fail-'));
    const before = installerTempDirs();
    try {
        // -Version + a nonexistent repo makes the zip download 404 after the
        // temp dir has been created — the exact residue path issue #958 fixes.
        const result = spawnSync(
            'pwsh',
            [
                '-NoProfile',
                '-File',
                installScript,
                '-CopilotHome',
                home,
                '-Force',
                '-FromRelease',
                '-Version',
                'v0.0.0-mr958-doesnotexist',
                '-Repo',
                'svg153/mr958-nonexistent-repo',
            ],
            {
                cwd: repoRoot,
                timeout: INSTALL_TIMEOUT_MS,
                encoding: 'utf8',
                env: { ...process.env, COPILOT_HOME: home },
            }
        );
        const timedOut = result.error?.code === 'ETIMEDOUT' || Boolean(result.signal);
        assert.equal(timedOut, false, 'failed-download install timed out');
        assert.notEqual(result.status, 0, 'the simulated download failure must abort the install');

        // The installer must have created its temp dir and then removed it in
        // finally: no new residue, and nothing installed into the home.
        const after = installerTempDirs();
        assert.deepEqual(
            after.filter((name) => !before.includes(name)),
            [],
            `leftover installer temp dirs after failed download: ${after.join(', ')}`
        );
        assert.ok(
            !existsSync(join(home, 'extensions', 'model-router')),
            'failed install must not create the extension directory'
        );
    } finally {
        await removeTempDir(home);
    }
});

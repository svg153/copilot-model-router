// Issue #958: install.ps1 must clean up its %TEMP% download directory on
// EVERY exit path — success, download failure, checksum failure or cancel —
// not only on success. Before this fix the only Remove-Item of the temp dir
// ran at the very end of the script, so any throw left residue in %TEMP%.
//
// Issue #976: the behavioral layer is hermetic. It makes zero network calls
// and depends on nothing outside this file:
//  1. Static structure checks on install.ps1 (always run, no pwsh needed):
//     a top-level try/finally wraps the install flow and its finally block
//     removes only $downloadTempDir (never %TEMP% itself).
//  2. Behavioral checks (skipped without pwsh, like install-backup-restore):
//     a real temp directory named with the installer's convention is created
//     in os.tmpdir() and the real cleanup statement extracted from install
//     .ps1's finally block is executed against it inside a simulated
//     try/finally — once with a thrown "download failure" in the try body
//     and once on the success path. No leftover model-router-install-* dir
//     may survive either run, and the temp folder root itself must stay
//     intact.
//
// Determinism rules (issue #976):
//  - zero network calls: nothing here resolves or downloads a URL;
//  - no parallelism: node:test runs the tests of this file sequentially in
//    definition order, and every simulated temp dir carries a unique
//    per-run token (pid + start timestamp), so parallel suite files and
//    previous runs can never pollute the before/after residue comparison;
//  - the residue scan only looks at directories matching that token, never
//    at unrelated model-router-install-* dirs other tests may create.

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

// Upper bound for one simulated cleanup run; generous for pwsh startup, far
// below the old network-era budget.
const CLEANUP_TIMEOUT_MS = 60000;

// Unique per-run token (pid + start timestamp) baked into every simulated
// temp dir name so the residue comparison below is collision-proof.
const RUN_TOKEN = `${process.pid}-${Date.now()}`;

/**
 * Probe pwsh (PowerShell 7) availability once; the behavioral tests skip when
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

/** Names of simulated installer temp dirs created by THIS run only. */
function runTempDirs() {
    return readdirSync(tmpdir()).filter((name) => name.startsWith(`model-router-install-${RUN_TOKEN}-`));
}

/**
 * Extract the real cleanup statement from install.ps1's finally block so the
 * behavioral checks exercise the shipped cleanup line, not a copy of it.
 *
 * @returns {string} the trimmed Remove-Item statement for $downloadTempDir.
 */
function extractCleanupLine() {
    const script = readFileSync(installScript, 'utf8');
    const finallyMatch = script.match(/finally\s*{[\s\S]*?\n}/);
    assert.ok(finallyMatch, 'install.ps1 must have a finally block');
    const cleanup = finallyMatch[0].match(/Remove-Item[^\n]*\$downloadTempDir[^\n]*/);
    assert.ok(cleanup, 'the finally block must remove $downloadTempDir');
    return cleanup[0].trim();
}

/**
 * Run one simulated installer cleanup scenario in pwsh: a real temp directory
 * following the installer's naming convention is created, `bodySource` runs
 * inside the try (succeeding, or throwing like the real failure paths), and
 * the real cleanup line extracted from install.ps1 runs in the finally. No
 * network involved anywhere.
 *
 * @param {string} scenarioLabel suffix for the simulated temp dir name.
 * @param {string} bodySource PowerShell statements for the try block.
 * @returns {{ status: number | null }} the pwsh exit status.
 */
function runCleanupScenario(scenarioLabel, bodySource) {
    const dirName = `model-router-install-${RUN_TOKEN}-${scenarioLabel}`;
    const script = [
        '$ErrorActionPreference = "Stop"',
        `$downloadTempDir = Join-Path ([IO.Path]::GetTempPath()) "${dirName}"`,
        'New-Item -ItemType Directory -Path $downloadTempDir -Force | Out-Null',
        'Set-Content -LiteralPath (Join-Path $downloadTempDir "model-router-fixture.zip") -Value "fixture"',
        'try {',
        bodySource,
        '} finally {',
        extractCleanupLine(),
        '}',
    ].join('\n');
    const result = spawnSync('pwsh', ['-NoProfile', '-Command', script], {
        timeout: CLEANUP_TIMEOUT_MS,
        encoding: 'utf8',
    });
    assert.ifError(result.error);
    return { status: result.status };
}

// ---- 1. Static structure: try/finally with scoped cleanup -------------------

test('install.ps1 wraps the install flow in a top-level try/finally', () => {
    const script = readFileSync(installScript, 'utf8');
    const tryIdx = script.indexOf('try {');
    const finallyIdx = script.search(/finally\s*{/);
    assert.notEqual(tryIdx, -1, 'install.ps1 must contain a try block');
    assert.notEqual(finallyIdx, -1, 'install.ps1 must contain a finally block');
    assert.ok(tryIdx < finallyIdx, 'finally must follow the try block');
    // The try must open before the release download logic it protects.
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

// ---- 2. Behavioral (hermetic): cleanup runs on every exit path --------------

test('a simulated download failure leaves no model-router-install-* residue', { skip: skipReason }, async () => {
    const sentinel = mkdtempSync(join(tmpdir(), 'mr976-sentinel-'));
    const before = runTempDirs();
    let sentinelSurvived = false;
    try {
        // The try body throws exactly like the real download/checksum failure
        // paths of issue #958; the finally must still run the real cleanup.
        const { status } = runCleanupScenario('fail', 'throw "simulated download failure"');
        assert.notEqual(status, 0, 'the simulated download failure must abort the run');
        const leftover = runTempDirs().filter((name) => !before.includes(name));
        assert.deepEqual(leftover, [], `leftover temp dirs after failed cleanup run: ${leftover.join(', ')}`);
        sentinelSurvived = existsSync(sentinel);
    } finally {
        await removeTempDir(sentinel);
    }
    // Scoped cleanup: the temp folder root and unrelated dirs survive.
    assert.ok(sentinelSurvived, 'cleanup must never delete the temp folder root or unrelated dirs');
});

test('a simulated successful install also removes the temp dir', { skip: skipReason }, async () => {
    const sentinel = mkdtempSync(join(tmpdir(), 'mr976-sentinel-'));
    const before = runTempDirs();
    let sentinelSurvived = false;
    try {
        const { status } = runCleanupScenario('ok', 'Write-Host "installed"');
        assert.equal(status, 0, 'the simulated successful run must exit cleanly');
        const leftover = runTempDirs().filter((name) => !before.includes(name));
        assert.deepEqual(leftover, [], `leftover temp dirs after successful cleanup run: ${leftover.join(', ')}`);
        sentinelSurvived = existsSync(sentinel);
    } finally {
        await removeTempDir(sentinel);
    }
    assert.ok(sentinelSurvived, 'cleanup must never delete the temp folder root or unrelated dirs');
});

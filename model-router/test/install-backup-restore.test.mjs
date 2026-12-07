// Issue #605: CI coverage for the backup/restore logic in install.ps1.
//
// install.ps1 preserves a user's artifacts/routing.json across reinstalls:
// before overwriting an existing installation it keeps the current routing.json
// in memory ($savedRouting) and writes it back afterwards, so model routing
// configuration survives an update. These tests exercise that flow end-to-end
// against a throwaway COPILOT_HOME — never the real user tree or the browser
// registration — by invoking the real install.ps1 with the -CopilotHome and
// -Force parameters it already exposes (the testability seam).
//
// The suite skips when pwsh (PowerShell 7) is unavailable, so it stays green on
// machines without it; the dedicated CI job in .github/workflows/test.yml runs
// on windows-latest where pwsh is preinstalled.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './suite-helpers.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const installScript = join(repoRoot, 'install.ps1');

// Upper bound for one install run; a hung Read-Host must not hang the suite.
const INSTALL_TIMEOUT_MS = 120000;

/**
 * Probe pwsh (PowerShell 7) availability once. install.ps1 needs pwsh; when it
 * is missing the whole suite skips instead of failing.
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

/**
 * Run the real install.ps1 against a throwaway COPILOT_HOME.
 *
 * @param {string} home Target COPILOT_HOME directory (throwaway).
 * @param {object} [opts]
 * @param {boolean} [opts.force] Pass -Force to skip the overwrite prompt.
 * @param {string} [opts.input] Stdin fed to the script (used for the prompt).
 * @returns {{status: number|null, stdout: string, stderr: string, timedOut: boolean}}
 */
function runInstall(home, { force = false, input = '' } = {}) {
    const args = ['-NoProfile', '-File', installScript, '-CopilotHome', home];
    if (force) args.push('-Force');
    const result = spawnSync('pwsh', args, {
        cwd: repoRoot,
        timeout: INSTALL_TIMEOUT_MS,
        encoding: 'utf8',
        input,
        env: { ...process.env, COPILOT_HOME: home },
    });
    return {
        status: result.status,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        timedOut: result.error?.code === 'ETIMEDOUT' || Boolean(result.signal),
    };
}

/** Path to the installed routing.json under a throwaway home. */
function routingJsonPath(home) {
    return join(home, 'extensions', 'model-router', 'artifacts', 'routing.json');
}

/** Path to the installed extension directory under a throwaway home. */
function extensionDir(home) {
    return join(home, 'extensions', 'model-router');
}

// A payload with CRLF line endings, non-ASCII characters and no trailing
// newline: the hardest case for a backup/restore byte-for-byte round-trip.
const ROUTING_PAYLOAD =
    '{\r\n  "version": 1,\r\n  "roles": {\r\n    "default": "café ✓"\r\n  }\r\n}';

// ---- 1. Fresh install -------------------------------------------------------
// An empty COPILOT_HOME: the script must create the extension and an empty
// artifacts/ directory, but must NOT create routing.json (there is nothing to
// back up) and must not claim it preserved anything.
test('fresh install creates the extension and an empty artifacts dir', { skip: skipReason }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'mr605-fresh-'));
    try {
        const run = runInstall(home);
        assert.equal(run.timedOut, false, 'install timed out');
        assert.equal(run.status, 0, `install failed: ${run.stderr}`);
        assert.ok(existsSync(extensionDir(home)), 'extension dir was not created');
        assert.ok(
            existsSync(join(extensionDir(home), 'routing-core.mjs')),
            'routing-core.mjs was not copied'
        );
        assert.ok(existsSync(join(extensionDir(home), 'artifacts')), 'artifacts dir missing');
        assert.ok(!existsSync(routingJsonPath(home)), 'fresh install must not create routing.json');
        assert.ok(
            !run.stdout.includes('Se conservará'),
            'fresh install must not report preserving routing.json'
        );
    } finally {
        await removeTempDir(home);
    }
});

// ---- 2. Reinstall restores routing.json byte-for-byte ------------------------
// A saved routing.json (CRLF + unicode, no trailing newline) must survive the
// overwrite and come back byte-identical — the core guarantee of issue #605.
test('reinstall restores routing.json byte-for-byte', { skip: skipReason }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'mr605-restore-'));
    try {
        // First install to lay down the extension skeleton.
        const first = runInstall(home);
        assert.equal(first.status, 0, `first install failed: ${first.stderr}`);

        // Simulate a user's saved routing config.
        writeFileSync(routingJsonPath(home), ROUTING_PAYLOAD, 'utf8');
        const before = readFileSync(routingJsonPath(home));

        // Reinstall over the existing installation.
        const second = runInstall(home, { force: true });
        assert.equal(second.timedOut, false, 'reinstall timed out');
        assert.equal(second.status, 0, `reinstall failed: ${second.stderr}`);
        assert.ok(
            second.stdout.includes('Se conservará'),
            'reinstall must report preserving routing.json'
        );

        // The restored file must be byte-identical to what we saved.
        const after = readFileSync(routingJsonPath(home));
        assert.equal(after.length, before.length, 'restored file length differs');
        assert.equal(Buffer.compare(after, before), 0, 'restored routing.json is not byte-identical');
    } finally {
        await removeTempDir(home);
    }
});

// ---- 3. Reinstall without a prior routing.json leaves none behind ------------
// With nothing to back up, the reinstall must not fabricate a routing.json.
test('reinstall without a prior routing.json leaves none behind', { skip: skipReason }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'mr605-noprior-'));
    try {
        // First install lays down the extension + empty artifacts dir.
        const first = runInstall(home);
        assert.equal(first.status, 0, `first install failed: ${first.stderr}`);
        assert.ok(!existsSync(routingJsonPath(home)), 'precondition: no routing.json yet');

        // Reinstall; there is no routing.json to back up, so none should appear.
        const second = runInstall(home, { force: true });
        assert.equal(second.timedOut, false, 'reinstall timed out');
        assert.equal(second.status, 0, `reinstall failed: ${second.stderr}`);
        assert.ok(!existsSync(routingJsonPath(home)), 'reinstall must not create routing.json');
        assert.ok(
            !second.stdout.includes('Se conservará'),
            'reinstall with no routing.json must not report preserving one'
        );
    } finally {
        await removeTempDir(home);
    }
});

// ---- 4. Cancelling the overwrite prompt preserves routing.json ---------------
// Answering "N" to the prompt must abort before touching anything, leaving the
// saved routing.json intact.
test('answering N to the overwrite prompt cancels and preserves routing.json', { skip: skipReason }, async () => {
    const home = mkdtempSync(join(tmpdir(), 'mr605-cancel-'));
    try {
        // Lay down the extension and a saved routing config.
        const first = runInstall(home);
        assert.equal(first.status, 0, `first install failed: ${first.stderr}`);
        writeFileSync(routingJsonPath(home), ROUTING_PAYLOAD, 'utf8');
        const before = readFileSync(routingJsonPath(home));

        // Reinstall WITHOUT -Force, answering "N" to the prompt.
        const second = runInstall(home, { force: false, input: 'N\n' });
        assert.equal(second.timedOut, false, 'cancelled install timed out');
        assert.equal(second.status, 0, `cancelled install failed: ${second.stderr}`);
        assert.ok(second.stdout.includes('Cancelado'), 'answering N must report cancellation');

        // The saved routing.json must be untouched.
        const after = readFileSync(routingJsonPath(home));
        assert.equal(Buffer.compare(after, before), 0, 'routing.json changed after cancel');
    } finally {
        await removeTempDir(home);
    }
});

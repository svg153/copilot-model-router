// Issue #978: declarative skip reasons + the `SKIPPED TESTS (n):` summary.
//
// The summary reporter (scripts/lib/skip-summary-reporter.mjs) is wired into
// `npm test` alongside the default spec reporter. These tests cover the pure
// helpers, an end-to-end run of the reporter against a fixture suite with a
// declared skip and an undeclared one, and the wiring guard on package.json.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    NO_REASON_MARKER,
    isSkipEvent,
    renderSkipSummary,
    repoRelativePath,
    skipEntryFrom,
} from '../../scripts/lib/skip-summary-reporter.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPORTER = join(repoRoot, 'scripts', 'lib', 'skip-summary-reporter.mjs');

// ---- pure helpers -----------------------------------------------------------

test('isSkipEvent accepts pass/fail events with a skip reason or bare true', () => {
    assert.equal(isSkipEvent({ type: 'test:pass', data: { skip: 'needs pwsh' } }), true);
    assert.equal(isSkipEvent({ type: 'test:fail', data: { skip: true } }), true);
    assert.equal(isSkipEvent({ type: 'test:pass', data: {} }), false);
    assert.equal(isSkipEvent({ type: 'test:pass', data: { skip: false } }), false);
    assert.equal(isSkipEvent({ type: 'test:pass', data: { skip: '' } }), false);
    assert.equal(isSkipEvent({ type: 'test:summary', data: {} }), false);
});

test('skipEntryFrom keeps the declared reason and flags bare skips', () => {
    const declared = skipEntryFrom({
        type: 'test:pass',
        data: { name: 'a test', file: '/repo/model-router/test/x.test.mjs', skip: 'repo-only test' },
    });
    assert.deepEqual(declared, { file: '/repo/model-router/test/x.test.mjs', name: 'a test', reason: 'repo-only test' });

    const bare = skipEntryFrom({ type: 'test:pass', data: { name: 'b', file: 'f', skip: true } });
    assert.equal(bare.reason, NO_REASON_MARKER);
});

test('renderSkipSummary emits the block with id + reason per skip', () => {
    const block = renderSkipSummary([
        { file: 'model-router/test/a.test.mjs', name: 't1', reason: 'pwsh absent' },
        { file: 'model-router/test/b.test.mjs', name: 't2', reason: NO_REASON_MARKER },
    ]);
    assert.match(block, /^SKIPPED TESTS \(2\):\n/);
    assert.ok(block.includes('  - model-router/test/a.test.mjs > t1: pwsh absent\n'));
    assert.ok(block.includes('  - model-router/test/b.test.mjs > t2: (no reason declared'));
    assert.equal(renderSkipSummary([]), 'SKIPPED TESTS (0):\n  (none)\n');
});

test('repoRelativePath relativizes inside the cwd and keeps outside paths absolute', () => {
    assert.equal(repoRelativePath(join(repoRoot, 'model-router', 'test', 'x.test.mjs'), repoRoot),
        'model-router/test/x.test.mjs');
    const outside = join(tmpdir(), 'outside.test.mjs');
    assert.equal(repoRelativePath(outside, repoRoot), outside);
});

test('repoRelativePath keeps cross-drive paths absolute (Windows CI D: workspace vs C: temp)', () => {
    // CI checkouts live on D:\a\... while os.tmpdir() stays on C:\...;
    // relative() then returns an absolute path instead of a '..' prefix,
    // and the helper must not mangle it into forward slashes.
    const cwd = sep === '\\' ? 'D:\\a\\copilot-model-router\\copilot-model-router' : '/repo';
    const file = sep === '\\' ? 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\outside.test.mjs' : '/tmp/outside.test.mjs';
    assert.equal(repoRelativePath(file, cwd), file);
});

// ---- end-to-end reporter run ------------------------------------------------

test('the reporter prints SKIPPED TESTS with reasons for a real run', { timeout: 60_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'skip-reporter-'));
    try {
        writeFileSync(join(dir, 'fixture.test.mjs'), [
            "import test from 'node:test';",
            "import assert from 'node:assert/strict';",
            "test('passing', () => assert.ok(true));",
            "test('skipped with reason', { skip: 'pwsh (PowerShell 7) not available; needs the PowerShell 7 platform' }, () => {});",
            "test('skipped without reason', { skip: true }, () => {});",
            '',
        ].join('\n'));
        // A nested `node --test` inherits NODE_TEST_CONTEXT from the outer
        // runner and refuses to run files recursively; same pattern as
        // goldens-update-script.test.mjs / run-tests-isolated.test.mjs.
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const res = spawnSync(process.execPath, [
            '--test',
            // On Windows an absolute --test-reporter path must be a file URL;
            // a bare `C:\...` is rejected with ERR_UNSUPPORTED_ESM_URL_SCHEME.
            `--test-reporter=${pathToFileURL(REPORTER).href}`,
            join(dir, 'fixture.test.mjs'),
        ], { cwd: repoRoot, encoding: 'utf8', env, timeout: 50_000 });
        assert.equal(res.status, 0, `reporter run failed:\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /SKIPPED TESTS \(2\):/);
        assert.match(res.stdout, /skipped with reason: pwsh \(PowerShell 7\) not available; needs the PowerShell 7 platform/);
        assert.match(res.stdout, /skipped without reason: \(no reason declared/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---- wiring guard ------------------------------------------------------------

test('package.json "test" wires the skip-summary reporter', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    const command = pkg.scripts?.test ?? '';
    assert.match(command, /--test-reporter=\S*skip-summary-reporter\.mjs/);
    // The spec reporter stays in the chain so per-test output is preserved.
    assert.match(command, /--test-reporter=spec/);
});

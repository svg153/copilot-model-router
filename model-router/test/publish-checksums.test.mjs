// Issue #945: release integrity — scripts/publish-checksums.mjs publishes a
// sha256sum-style SHA256SUMS.txt alongside every release zip so install.ps1
// (-FromRelease) can verify what it downloads. These tests pin the file
// format, the parser's tolerance/rejection behavior, and the CLI's dry-run
// end-to-end path (real file on disk, real SHA256, no network, no upload).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
    buildChecksumFile,
    parseChecksumFile,
    parseArgs,
    sha256File,
} from '../../scripts/publish-checksums.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const scriptPath = resolve(repoRoot, 'scripts', 'publish-checksums.mjs');

const SAMPLE_SHA = 'a'.repeat(64);
const SAMPLE_SHA2 = `b3${'c'.repeat(62)}`;

test('buildChecksumFile: sha256sum-style format, two spaces, trailing newline', () => {
    const content = buildChecksumFile([
        { name: 'model-router-v1.0.195.zip', sha256: SAMPLE_SHA.toUpperCase() },
        { name: 'other.bin', sha256: SAMPLE_SHA2 },
    ]);
    const lines = content.split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0], `${SAMPLE_SHA}  model-router-v1.0.195.zip`);
    assert.equal(lines[1], `${SAMPLE_SHA2}  other.bin`);
    assert.equal(lines[2], '');
});

test('buildChecksumFile: rejects empty input and invalid entries', () => {
    assert.throws(() => buildChecksumFile([]), /non-empty array/);
    assert.throws(() => buildChecksumFile([{ name: '', sha256: SAMPLE_SHA }]), /invalid asset name/);
    assert.throws(() => buildChecksumFile([{ name: 'x.zip', sha256: 'deadbeef' }]), /invalid sha256/);
});

test('parseChecksumFile: round-trips buildChecksumFile output', () => {
    const entries = [
        { name: 'model-router-v1.0.195.zip', sha256: SAMPLE_SHA },
        { name: 'SHA256SUMS.txt', sha256: SAMPLE_SHA2 },
    ];
    const parsed = parseChecksumFile(buildChecksumFile(entries));
    assert.deepEqual(parsed, entries);
});

test('parseChecksumFile: tolerates CRLF, extra spaces, blank lines and uppercase hex', () => {
    const content = `\r\n${SAMPLE_SHA}   model-router-v1.0.0.zip\r\n\r\n${SAMPLE_SHA2.toUpperCase()}  second.zip\r\n`;
    const parsed = parseChecksumFile(content);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].name, 'model-router-v1.0.0.zip');
    assert.equal(parsed[0].sha256, SAMPLE_SHA);
    assert.equal(parsed[1].sha256, SAMPLE_SHA2);
});

test('parseChecksumFile: malformed line fails with its line number', () => {
    const content = `${SAMPLE_SHA}  good.zip\nnot-a-hash  bad.zip\n`;
    assert.throws(() => parseChecksumFile(content), /malformed line 2/);
});

test('parseChecksumFile: empty file fails', () => {
    assert.throws(() => parseChecksumFile('\n\n  \n'), /no entries/);
});

test('parseArgs: collects repeated --asset and flags', () => {
    const opts = parseArgs([
        '--tag', 'v1.0.195',
        '--asset', 'a.zip',
        '--asset', 'b.zip',
        '--repo', 'owner/name',
        '--out', 'SUMS.txt',
        '--dry-run',
    ]);
    assert.equal(opts.tag, 'v1.0.195');
    assert.deepEqual(opts.assets, ['a.zip', 'b.zip']);
    assert.equal(opts.repo, 'owner/name');
    assert.equal(opts.out, 'SUMS.txt');
    assert.equal(opts.dryRun, true);
});

test('parseArgs: unknown argument throws', () => {
    assert.throws(() => parseArgs(['--nope']), /Unknown argument: --nope/);
});

test('CLI dry-run: writes SHA256SUMS.txt matching the real digest, exit 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'publish-checksums-'));
    const assetPath = join(dir, 'model-router-v1.0.195.zip');
    const payload = Buffer.from('fake-zip-bytes-945');
    writeFileSync(assetPath, payload);
    const expected = createHash('sha256').update(payload).digest('hex');
    const outPath = join(dir, 'SHA256SUMS.txt');

    const result = spawnSync(
        process.execPath,
        [scriptPath, '--tag', 'v1.0.195', '--asset', assetPath, '--out', outPath, '--dry-run'],
        { encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(sha256File(assetPath), expected);
    const parsed = parseChecksumFile(readFileSync(outPath, 'utf8'));
    assert.deepEqual(parsed, [{ sha256: expected, name: 'model-router-v1.0.195.zip' }]);
    assert.match(result.stdout, /dry-run/);
});

test('CLI: missing --tag exits 2, missing --asset exits 2, missing asset file exits 1', () => {
    const noTag = spawnSync(process.execPath, [scriptPath, '--asset', 'x.zip', '--dry-run'], { encoding: 'utf8' });
    assert.equal(noTag.status, 2);

    const dir = mkdtempSync(join(tmpdir(), 'publish-checksums-'));
    const noAssets = spawnSync(process.execPath, [scriptPath, '--tag', 'v1.0.195', '--dry-run'], { encoding: 'utf8' });
    assert.equal(noAssets.status, 2);

    const missing = spawnSync(
        process.execPath,
        [scriptPath, '--tag', 'v1.0.195', '--asset', join(dir, 'nope.zip'), '--dry-run'],
        { encoding: 'utf8' },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /asset not found/);
});

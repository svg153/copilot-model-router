// Issue #521: the vendored three.js binaries in model-router/vendor/ are
// committed to the repo and served to the 3D canvas tab, but nothing verified
// that the bytes on disk still match the published build. vendor/checksums.txt
// pins the SHA-256 of every committed binary; this test recomputes each hash
// and fails with a clear message when a binary diverges, is missing, or exists
// without a pinned entry. Offline and filesystem-only (no network).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const vendorDir = resolve(repoRoot, 'model-router', 'vendor');
const checksumsPath = resolve(vendorDir, 'checksums.txt');

// Binaries whose integrity is pinned. checksums.txt itself is documentation,
// not a served artifact.
const BINARY_RE = /\.js$/;

/**
 * Parse checksums.txt content (format: "<sha256-hex>  <name>", one entry per
 * line, sha256sum style). Blank lines are ignored; malformed lines are
 * reported instead of silently skipped. Returns { entries, problems }.
 */
export function parseChecksums(content) {
    const entries = new Map();
    const problems = [];
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (line === '') continue;
        const match = line.match(/^([0-9a-fA-F]{64})\s+(.+)$/);
        if (!match) {
            problems.push(`checksums.txt line ${i + 1} is not "<sha256-hex>  <name>": "${line}"`);
            continue;
        }
        entries.set(match[2].trim(), match[1].toLowerCase());
    }
    return { entries, problems };
}

/**
 * Verify checksums.txt against the vendor directory. `hashOf` computes the
 * SHA-256 hex digest of a file's bytes (injectable for unit tests). Returns
 * a list of human-readable problems ([] when everything matches).
 */
export function verifyVendorChecksums(content, listBinaries, hashOf) {
    const problems = [];
    const { entries, problems: parseProblems } = parseChecksums(content);
    problems.push(...parseProblems);
    const binaries = listBinaries();
    for (const name of binaries) {
        const expected = entries.get(name);
        if (expected === undefined) {
            problems.push(`${name} has no entry in checksums.txt (pin its SHA-256)`);
            continue;
        }
        let actual;
        try {
            actual = hashOf(name);
        } catch {
            problems.push(`${name} is listed in checksums.txt but does not exist`);
            continue;
        }
        if (actual !== expected) {
            problems.push(
                `${name} checksum mismatch: expected ${expected}, got ${actual} ` +
                    `(vendored binary was modified or corrupted — restore it from the ` +
                    `published build documented in vendor/README.md)`
            );
        }
    }
    for (const name of entries.keys()) {
        if (!binaries.includes(name)) {
            problems.push(`checksums.txt lists ${name} but no such binary exists in vendor/`);
        }
    }
    return problems;
}

const sha256File = (name) =>
    createHash('sha256').update(readFileSync(resolve(vendorDir, name))).digest('hex');

// ---- 1. The real vendor/ directory passes the guard --------------------------
test('vendored three.js binaries match their pinned SHA-256 checksums', () => {
    assert.ok(existsSync(checksumsPath), 'model-router/vendor/checksums.txt must exist');
    const content = readFileSync(checksumsPath, 'utf8');
    const binaries = readdirSync(vendorDir).filter((f) => BINARY_RE.test(f));
    assert.ok(
        binaries.length > 0,
        'expected at least one vendored .js binary in model-router/vendor/'
    );
    const problems = verifyVendorChecksums(content, () => binaries, sha256File);
    assert.deepEqual(problems, [], `vendor integrity problems: ${problems.join('; ')}`);
});

// ---- 2. A tampered binary fails the guard ------------------------------------
// Unit proof (issue acceptance): flipping one byte of a vendored binary is
// detected with a message naming the file and both hashes.
test('verifyVendorChecksums flags a corrupted binary', () => {
    const content =
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  fake.js\n';
    const problems = verifyVendorChecksums(content, () => ['fake.js'], () =>
        'b'.repeat(64)
    );
    assert.equal(problems.length, 1);
    assert.match(problems[0], /fake\.js checksum mismatch/);
    assert.match(problems[0], /a{64}/);
    assert.match(problems[0], /b{64}/);
});

// ---- 3. A binary without a pinned entry fails the guard ----------------------
test('verifyVendorChecksums flags a binary missing from checksums.txt', () => {
    const problems = verifyVendorChecksums('', () => ['three.module.min.js'], () => 'a'.repeat(64));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /three\.module\.min\.js has no entry in checksums\.txt/);
});

// ---- 4. A stale entry for a removed binary fails the guard -------------------
test('verifyVendorChecksums flags a checksums.txt entry with no binary', () => {
    const content = `${'a'.repeat(64)}  gone.js\n`;
    const problems = verifyVendorChecksums(content, () => [], () => 'a'.repeat(64));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /checksums\.txt lists gone\.js but no such binary exists/);
});

// ---- 5. Malformed lines are reported, not skipped ----------------------------
test('verifyVendorChecksums reports malformed checksum lines', () => {
    const problems = verifyVendorChecksums('not-a-hash  fake.js\n', () => [], () => 'a'.repeat(64));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /line 1 is not "<sha256-hex>/);
});

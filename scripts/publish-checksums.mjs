// Issue #945: release integrity — publish SHA256SUMS.txt as an extra asset on
// every GitHub release so install.ps1 (-FromRelease) can verify the zip it
// downloads. Threat model: covers transport corruption/tampering of the
// artifact; it does NOT protect against a compromised origin release, because
// the checksum file ships from the same release as the artifact.
//
// CLI usage:
//   node scripts/publish-checksums.mjs --tag v1.0.195 \
//       --asset model-router-v1.0.195.zip [--repo owner/name] [--out SHA256SUMS.txt] [--dry-run]
//
// Exit codes: 0 ok, 1 runtime failure (missing asset, gh error), 2 usage error.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const SHA256_RE = /^[a-f0-9]{64}$/i;
const LINE_RE = /^([a-f0-9]{64})[ \t]+(\S.*)$/i;

/**
 * Compute the lowercase hex SHA256 of a file.
 * @param {string} filePath absolute or relative path to the artifact.
 * @returns {string} 64-char lowercase hex digest.
 */
export function sha256File(filePath) {
    const hash = createHash('sha256');
    hash.update(readFileSync(filePath));
    return hash.digest('hex');
}

/**
 * Build a sha256sum-style checksum file (two spaces between digest and name).
 * @param {{name: string, sha256: string}[]} entries one entry per asset.
 * @returns {string} file content, one `<sha>  <name>` line per entry.
 */
export function buildChecksumFile(entries) {
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error('buildChecksumFile: entries must be a non-empty array');
    }
    return entries
        .map((entry) => {
            const { name, sha256 } = entry ?? {};
            if (typeof name !== 'string' || name.trim() === '') {
                throw new Error(`buildChecksumFile: invalid asset name: ${JSON.stringify(name)}`);
            }
            if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
                throw new Error(`buildChecksumFile: invalid sha256 for ${name}`);
            }
            return `${sha256.toLowerCase()}  ${name}`;
        })
        .join('\n') + '\n';
}

/**
 * Parse a sha256sum-style checksum file. Accepts one-or-more spaces, CRLF
 * line endings and blank lines; rejects malformed lines with their line
 * number so CI failures point straight at the broken entry.
 * @param {string} text raw content of SHA256SUMS.txt.
 * @returns {{sha256: string, name: string}[]} parsed entries, digests lowercased.
 */
export function parseChecksumFile(text) {
    const lines = String(text).split(/\r?\n/);
    const entries = [];
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (line === '') continue;
        const match = LINE_RE.exec(line);
        if (!match) {
            throw new Error(`parseChecksumFile: malformed line ${i + 1}: ${line}`);
        }
        entries.push({ sha256: match[1].toLowerCase(), name: match[2].trim() });
    }
    if (entries.length === 0) {
        throw new Error('parseChecksumFile: file contains no entries');
    }
    return entries;
}

/**
 * Minimal CLI argument parser for the flags this script supports.
 * @param {string[]} argv process.argv slice (after node + script).
 * @returns {{tag: string|null, assets: string[], repo: string|null, out: string, dryRun: boolean}}
 */
export function parseArgs(argv) {
    const opts = { tag: null, assets: [], repo: null, out: 'SHA256SUMS.txt', dryRun: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--tag') opts.tag = argv[++i] ?? null;
        else if (arg === '--asset') opts.assets.push(argv[++i] ?? '');
        else if (arg === '--repo') opts.repo = argv[++i] ?? null;
        else if (arg === '--out') opts.out = argv[++i] ?? opts.out;
        else if (arg === '--dry-run') opts.dryRun = true;
        else throw new Error(`Unknown argument: ${arg}`);
    }
    return opts;
}

/**
 * Entry point: compute digests, write SHA256SUMS.txt and (unless --dry-run)
 * upload it to the release with `gh release upload --clobber`.
 * @param {string[]} argv argument list (no node/script prefix).
 * @returns {number} process exit code.
 */
export function main(argv) {
    let opts;
    try {
        opts = parseArgs(argv);
    } catch (err) {
        console.error(`publish-checksums: ${err.message}`);
        return 2;
    }
    if (!opts.tag || !opts.tag.startsWith('v')) {
        console.error('publish-checksums: --tag is required and must start with "v"');
        return 2;
    }
    if (opts.assets.length === 0) {
        console.error('publish-checksums: at least one --asset is required');
        return 2;
    }
    for (const asset of opts.assets) {
        if (!existsSync(asset)) {
            console.error(`publish-checksums: asset not found: ${asset}`);
            return 1;
        }
    }

    const entries = opts.assets.map((asset) => ({
        name: basename(asset),
        sha256: sha256File(asset),
    }));
    const content = buildChecksumFile(entries);
    writeFileSync(opts.out, content, 'utf8');
    for (const { sha256, name } of entries) {
        console.log(`${sha256}  ${name}`);
    }

    if (opts.dryRun) {
        console.log(`publish-checksums: dry-run, wrote ${opts.out} (no upload)`);
        return 0;
    }

    const ghArgs = ['release', 'upload', opts.tag, opts.out, '--clobber'];
    if (opts.repo) ghArgs.push('--repo', opts.repo);
    const result = spawnSync('gh', ghArgs, { stdio: 'inherit', encoding: 'utf8' });
    if (result.error || (result.status ?? 1) !== 0) {
        console.error(`publish-checksums: gh release upload failed for tag ${opts.tag}`);
        return 1;
    }
    console.log(`publish-checksums: uploaded ${opts.out} to release ${opts.tag}`);
    return 0;
}

const isCli =
    process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isCli) {
    process.exitCode = main(process.argv.slice(2));
}

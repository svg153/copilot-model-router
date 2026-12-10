// Issue #936: commit-message guard, invoked by the versioned `.githooks/commit-msg`
// hook and covered by model-router/test/commit-msg-guard.test.mjs.
//
// Two jobs, both learned in production:
//  1. Block secrets pasted into commit messages (ghp_/github_pat_/AKIA/sk-ant-
//     tokens, private-key headers, Slack tokens).
//  2. Block foreign review trailers: 220 commits were once contaminated with
//     `r11-review <review@local>` because agents copied identities from `git log`.
//
// Usage: node scripts/check-commit-msg.mjs <path-to-commit-msg-file>
// Exit 0 = message allowed, exit 1 = message rejected (problems printed to stderr).

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Secret-looking tokens. Patterns are intentionally narrow to avoid false
// positives on ordinary prose (e.g. hash-like words).
const SECRET_PATTERNS = [
    { re: /\bghp_[A-Za-z0-9]{20,}\b/, label: 'GitHub personal access token (ghp_)' },
    { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, label: 'GitHub fine-grained token (github_pat_)' },
    { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key id (AKIA)' },
    { re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/, label: 'Anthropic API key (sk-ant-)' },
    { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, label: 'Slack token (xox*)' },
    { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: 'private key header' },
];

// Forbidden trailer identities. The `r<N>-review` / review@local pair contaminated
// history when agents copied trailers from previous commits (see issue #936).
const FORBIDDEN_TRAILER_PATTERNS = [
    { re: /^(Co-authored-by|Signed-off-by|Author):.*review@local/i, label: 'review@local trailer' },
    { re: /^(Co-authored-by|Signed-off-by|Author):\s*r\d+-review\b/i, label: 'r<N>-review trailer' },
];

/** Strip git comment lines (git ignores them in the final message). */
function meaningfulLines(raw) {
    return raw.split(/\r?\n/).filter((line) => !line.startsWith('#'));
}

/**
 * Validate a raw commit-message string. Returns an array of problem
 * descriptions (empty = message allowed).
 */
export function validateCommitMessage(raw) {
    const problems = [];
    for (const line of meaningfulLines(raw)) {
        for (const { re, label } of SECRET_PATTERNS) {
            if (re.test(line)) {
                problems.push(`secret detectado (${label}) en el mensaje de commit`);
            }
        }
        for (const { re, label } of FORBIDDEN_TRAILER_PATTERNS) {
            if (re.test(line.trim())) {
                problems.push(`trailer prohibido (${label}) — los agentes no deben copiar identidades de git log`);
            }
        }
    }
    // Deduplicate: one message with three ghp_ tokens is one problem.
    return [...new Set(problems)];
}

// CLI entry: only run when executed directly, not when imported by tests.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
    const msgPath = process.argv[2];
    if (!msgPath) {
        console.error('usage: node scripts/check-commit-msg.mjs <commit-msg-file>');
        process.exit(2);
    }

    let raw;
    try {
        raw = readFileSync(msgPath, 'utf8');
    } catch (err) {
        console.error(`no se pudo leer el mensaje de commit: ${err.message}`);
        process.exit(2);
    }

    const problems = validateCommitMessage(raw);
    if (problems.length > 0) {
        console.error('commit-msg rechazado (issue #936):');
        for (const p of problems) console.error(`  - ${p}`);
        process.exit(1);
    }
    process.exit(0);
}

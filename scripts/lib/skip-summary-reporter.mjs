// Declarative skip summary reporter for `npm test` (issue #978).
//
// The node:test suite reports a bare "skipped N" count with no visible
// reason. This custom test reporter (loaded via
// `--test-reporter=./scripts/lib/skip-summary-reporter.mjs`) consumes the
// test stream alongside the default `spec` reporter and, when the run ends,
// prints a declarative block:
//
//   SKIPPED TESTS (n):
//     - <file> > <test name>: <declared reason>
//
// Convention (docs/testing.md section 6): every skip MUST carry a textual
// reason via node:test's `{ skip: 'reason' }` option. A skip declared as
// bare `skip: true` is still listed, but flagged with an explicit
// "(no reason declared ...)" marker so violations surface in CI output
// instead of passing silently.
//
// Exported as an async generator function: Node's runner passes the test
// event stream (TestsStream) as the sole argument and prints whatever the
// generator yields once the stream ends.

import { isAbsolute, relative, sep } from 'node:path';

/** Marker used when a skip carries no textual reason (`skip: true`). */
export const NO_REASON_MARKER =
    '(no reason declared — every skip must carry a textual reason via ' +
    "{ skip: 'reason' }; see docs/testing.md section 6)";

/**
 * True when an event carries a skipped test result. Skipped tests are
 * reported as `test:pass`/`test:fail` events with a `skip` field on the
 * event data (a reason string, or `true` for an undeclared skip).
 *
 * @param {object} event A TestsStream event.
 * @returns {boolean}
 */
export function isSkipEvent(event) {
    if (event?.type !== 'test:pass' && event?.type !== 'test:fail') return false;
    const skip = event.data?.skip;
    return skip === true || (typeof skip === 'string' && skip.length > 0);
}

/**
 * Extract the declarative skip entry from a skip event.
 *
 * @param {object} event A TestsStream event carrying `data.skip`.
 * @param {(file: string) => string} [cwdRel] Optional renderer for a
 *   repo-relative path; when omitted the raw reported path is kept.
 * @returns {{ file: string, name: string, reason: string }}
 */
export function skipEntryFrom(event, cwdRel) {
    const data = event?.data ?? {};
    const rawReason = data.skip;
    const reason = typeof rawReason === 'string' && rawReason.length > 0
        ? rawReason
        : NO_REASON_MARKER;
    const file = data.file ?? data.entryFile ?? '';
    return {
        file: file ? (cwdRel ? cwdRel(file) : file) : '(unknown file)',
        name: data.name ?? '(unnamed)',
        reason,
    };
}

/**
 * Render the declarative `SKIPPED TESTS (n):` block for a list of entries.
 * Exported for unit testing without spawning a full test run.
 *
 * @param {Array<{ file: string, name: string, reason: string }>} entries
 * @returns {string} The block, always ending with a newline.
 */
export function renderSkipSummary(entries) {
    const lines = [`SKIPPED TESTS (${entries.length}):`];
    if (entries.length === 0) {
        lines.push('  (none)');
    } else {
        for (const entry of entries) {
            lines.push(`  - ${entry.file} > ${entry.name}: ${entry.reason}`);
        }
    }
    return lines.join('\n') + '\n';
}

/**
 * Resolve a file path from the test stream to a repo-relative form.
 *
 * @param {string} file Absolute path reported by the runner.
 * @param {string} [cwd] Working directory of the run (repo root by default).
 * @returns {string}
 */
export function repoRelativePath(file, cwd = process.cwd()) {
    const rel = relative(cwd, file);
    // relative() yields an absolute path when cwd and file are on different
    // drives (Windows), so an isAbsolute guard is required alongside the '..'
    // check before treating rel as inside the repo.
    return rel && !rel.startsWith('..') && !isAbsolute(rel)
        ? rel.split(sep).join('/')
        : file;
}

export default async function* skipSummaryReporter(stream) {
    const skipped = [];
    for await (const event of stream) {
        if (isSkipEvent(event)) {
            skipped.push(skipEntryFrom(event, (file) => repoRelativePath(file)));
        }
    }
    yield renderSkipSummary(skipped);
}

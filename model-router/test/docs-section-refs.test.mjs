// Regression guard for #426: comments must not cite a docs section that does
// not exist (or the wrong one). Precedent: request-timeout.test.mjs cited
// "section 5" of docs/testing-ci.md when the timing policy lives in section 6
// (fixed in 2b02dd7, issue #423). This gate scans every tracked file for
// `docs/<file>.md ... section N` / `seccion N` references in comments and
// validates N against the target document's `## ` headings, plus a minimal
// keyword mapping (timing -> a section whose heading mentions "Timing",
// node/Node.js -> a section whose heading mentions "Node.js").

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
// This very file contains fixture strings that intentionally match the scan
// pattern ("section 99"); it is the guard implementation, not a comment that
// cites a real section, so it is excluded from the repo scan (same convention
// linters use for their own sources).
const SELF_PATH = 'model-router/test/docs-section-refs.test.mjs';

const REF_RE = /docs\/([\w.-]+\.md)[^.\n]*?(?:section|secci[oó]n)\s+(\d+)/i;

// Minimal keyword -> expected-section mapping (issue #426 spec): if the comment
// mentions the keyword near the reference, the cited section heading must
// contain the expected substring (case-insensitive). The node rule excludes
// bare version mentions ("Node 22", "Node.js 24") — those describe the runner
// runtime, not the Node.js support-policy section.
const KEYWORD_RULES = [
  { test: /timing/i, expected: 'timing' },
  { test: /\bnode(?:\.js)?\b(?!\s*v?\d)/i, expected: 'node.js' },
];

// Lines above the reference that still belong to the same comment block and
// therefore count as "the comment mentions" the keyword.
const CONTEXT_LINES_BEFORE = 4;

/** Find every docs-section reference in a text, with line numbers. */
export function findDocSectionRefs(text) {
  const refs = [];
  const lines = text.split('\n');
  lines.forEach((line, idx) => {
    const match = line.match(REF_RE);
    if (match) {
      refs.push({
        docFile: match[1],
        section: Number(match[2]),
        lineNo: idx + 1,
        line,
        lines,
      });
    }
  });
  return refs;
}

/** Headings of the `## ` sections of a markdown document, in order. */
export function getSectionHeadings(docText) {
  return docText
    .split('\n')
    .filter((l) => l.startsWith('## '))
    .map((l) => l.slice(3).trim());
}

/**
 * Validate one reference against the target document text.
 * Returns an error message prefixed with `filePath:lineNo:` or null when valid.
 */
export function validateDocSectionRef({ filePath, ref, docText }) {
  const { docFile, section, lineNo, lines } = ref;
  const headings = getSectionHeadings(docText);

  if (section > headings.length) {
    return `${filePath}:${lineNo}: cites ${docFile} section ${section}, but that document only has ${headings.length} section(s)`;
  }

  // Keyword mapping: only when the keyword appears in the reference line or
  // the comment lines immediately above it.
  const context = lines
    .slice(Math.max(0, lineNo - 1 - CONTEXT_LINES_BEFORE), lineNo)
    .join('\n');
  for (const rule of KEYWORD_RULES) {
    if (rule.test.test(context)) {
      const heading = headings[section - 1];
      if (!heading.toLowerCase().includes(rule.expected)) {
        return `${filePath}:${lineNo}: comment mentions "${rule.expected}" but ${docFile} section ${section} is "${heading}" (expected a section about ${rule.expected})`;
      }
    }
  }
  return null;
}

/** Validate every reference found in a text. Returns array of error messages. */
export function validateDocSectionRefs({ filePath, text, readDoc }) {
  const errors = [];
  for (const ref of findDocSectionRefs(text)) {
    const docPath = join(REPO_ROOT, 'docs', ref.docFile);
    if (!existsSync(docPath)) {
      errors.push(`${filePath}:${ref.lineNo}: cites ${ref.docFile}, but that document does not exist`);
      continue;
    }
    const err = validateDocSectionRef({ filePath, ref, docText: readDoc(docPath) });
    if (err) errors.push(err);
  }
  return errors;
}

// ── Unit: reference extraction ──────────────────────────────────────────────

test('findDocSectionRefs finds English and Spanish references with line numbers', () => {
  const text = [
    '// see docs/testing-ci.md section 6 before tweaking',
    '// nada: docs/testing-ci.md sin referencia',
    '// ver docs/configuration.md sección 2 para cadenas',
  ].join('\n');
  const refs = findDocSectionRefs(text);
  assert.equal(refs.length, 2);
  assert.deepEqual(
    refs.map((r) => [r.docFile, r.section, r.lineNo]),
    [
      ['testing-ci.md', 6, 1],
      ['configuration.md', 2, 3],
    ],
  );
});

// ── Unit: fixture validation ("section 99" must fail clearly) ───────────────

test('fixture: a comment citing section 99 fails with a clear file:line message', () => {
  const docText = [
    '# Testing & CI',
    '## 1. Commands / Comandos',
    '## 5. Node.js support policy',
    '## 6. Timing-sensitive tests (budget policy)',
  ].join('\n');
  const text = '// See docs/testing-ci.md section 99 for the budget policy.';
  const errors = validateDocSectionRefs({
    filePath: 'model-router/test/fake-fixture.test.mjs',
    text,
    readDoc: () => docText,
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /fake-fixture\.test\.mjs:1:/);
  assert.match(errors[0], /section 99/);
  assert.match(errors[0], /only has 3 section\(s\)/);
});

test('fixture: keyword mapping rejects a timing comment citing the Node.js section', () => {
  const docText = [
    '# Testing & CI',
    '## 1. Commands / Comandos',
    '## 2. README figure gates',
    '## 3. What CI runs',
    '## 4. Test coverage (regression gate)',
    '## 5. Node.js support policy',
    '## 6. Timing-sensitive tests (budget policy)',
  ].join('\n');
  const text = [
    '// Timing-budget policy: budgets >= 2x the interval.',
    '// See docs/testing-ci.md section 5 before changing margins.',
  ].join('\n');
  const errors = validateDocSectionRefs({
    filePath: 'model-router/test/fake-keyword.test.mjs',
    text,
    readDoc: () => docText,
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /fake-keyword\.test\.mjs:2:/);
  assert.match(errors[0], /expected a section about timing/);
});

test('fixture: bare runtime versions ("Node 22") do not trigger the node keyword rule', () => {
  const docText = [
    '## 1. Commands / Comandos',
    '## 2. README figure gates',
    '## 3. What CI runs',
    '## 4. Test coverage (regression gate)',
    '## 5. Node.js support policy',
  ].join('\n');
  const text = [
    '# Coverage still pinned to one matrix leg (ubuntu + Node 22,',
    '# like the other single-leg gates) (docs/testing-ci.md section 4).',
  ].join('\n');
  const errors = validateDocSectionRefs({
    filePath: 'model-router/test/fake-version.test.mjs',
    text,
    readDoc: () => docText,
  });
  assert.deepEqual(errors, []);
});

test('fixture: valid references and missing documents are handled', () => {
  const docText = '## 1. Commands\n## 2. README figure gates\n';
  const ok = validateDocSectionRefs({
    filePath: 'x.test.mjs',
    text: '// see docs/testing-ci.md section 2',
    readDoc: () => docText,
  });
  assert.deepEqual(ok, []);

  const missing = validateDocSectionRefs({
    filePath: 'x.test.mjs',
    text: '// see docs/nope-not-here.md section 1',
    readDoc: () => docText,
  });
  assert.equal(missing.length, 1);
  assert.match(missing[0], /nope-not-here\.md/);
  assert.match(missing[0], /does not exist/);
});

// ── Integration: the guard is green over the current repo ───────────────────

test('every docs section reference in tracked files is valid', () => {
  const ls = spawnSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(ls.status, 0, 'git ls-files failed');
  const files = ls.stdout.split('\n').map((f) => f.trim()).filter(Boolean);
  assert.ok(files.length > 0, 'git ls-files returned no files');

  const docCache = new Map();
  const readDoc = (docPath) => {
    if (!docCache.has(docPath)) docCache.set(docPath, readFileSync(docPath, 'utf8'));
    return docCache.get(docPath);
  };

  const errors = [];
  let scanned = 0;
  for (const file of files) {
    if (file === SELF_PATH) continue; // guard implementation, see SELF_PATH note
    let text;
    try {
      text = readFileSync(join(REPO_ROOT, file), 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\u0000')) continue; // binary artifact
    scanned += 1;
    errors.push(...validateDocSectionRefs({ filePath: file, text, readDoc }));
  }
  assert.ok(scanned > 0, 'no files scanned');
  assert.deepEqual(errors, [], `invalid docs section references:\n${errors.join('\n')}`);
});

#!/usr/bin/env node
// Issue #939: ES/EN docs section-parity gate (read-only CI step).
//
// The thematic docs under docs/ are written in two languages side by side.
// Their convention: every first- and second-level ATX heading outside fenced
// code blocks carries BOTH languages, separated by " / " (for example
// "## Overview / Visión general"). This gate fails when a heading in one of
// the bilingual docs carries only one language, so an ES/EN drift is caught
// in CI before readers see it.
//
// Out of scope (not duplicated here):
//   * README.md / README.en.md parity — covered by scripts/check-readme-i18n.mjs
//     (#231), which maps section names between the two files.
//   * docs/a11y-audit-r36.md — a round audit report written in Spanish only.
//   * docs/repo-hygiene.md — an operational doc written in Spanish only.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Docs written ES/EN side by side. Every level-1/level-2 heading must be a
 * pair ("English / Español"). Adding a new thematic bilingual doc here turns
 * the gate on for it; removing a file from the list must be a deliberate
 * decision documented in the PR.
 */
export const BILINGUAL_DOCS = [
  'docs/architecture.md',
  'docs/architecture/data-pipeline.md',
  'docs/architecture/renderer.md',
  'docs/architecture/routing.md',
  'docs/architecture/server.md',
  'docs/branch-protection.md',
  'docs/catalog-ui.md',
  'docs/ci.md',
  'docs/configuration.md',
  'docs/e2e.md',
  'docs/golden-files.md',
  'docs/model-data.md',
  'docs/sdk-contract.md',
  'docs/server-internals.md',
  'docs/snapshot-weight-strategy.md',
  'docs/testing.md',
  'docs/theming.md',
  'docs/token-threat-model.md',
  'docs/troubleshooting.md',
];

/** Maximum heading level the pairing rule applies to (1 = `#`, 2 = `##`). */
export const MAX_PAIRING_LEVEL = 2;

/** The separator that marks an ES/EN pair inside a heading. */
export const PAIR_SEPARATOR = ' / ';

export function normalizeEol(text) {
  return text.replace(/\r\n/g, '\n');
}

/**
 * Blank out fenced code blocks so `#` lines inside them (shell comments, YAML
 * keys, mermaid notes) are never mistaken for markdown headings.
 */
export function stripFencedCodeBlocks(text) {
  let inFence = false;
  return normalizeEol(text)
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return '';
      }
      return inFence ? '' : line;
    })
    .join('\n');
}

/**
 * Extract ATX headings up to `maxLevel` (outside code fences), in document
 * order, as { level, text } objects.
 */
export function headingsOf(text, maxLevel = MAX_PAIRING_LEVEL) {
  const clean = stripFencedCodeBlocks(text);
  const out = [];
  const re = new RegExp('^(#{1,' + maxLevel + '})[ \\t]+(.*?)[ \\t]*$', 'gm');
  let match;
  while ((match = re.exec(clean)) !== null) {
    out.push({ level: match[1].length, text: match[2] });
  }
  return out;
}

/**
 * True when a heading text is an ES/EN pair: splitting on " / " yields at
 * least two non-empty parts (e.g. "Overview / Visión general"). Internal
 * slashes inside a language side ("issues #821 / #898") do not disqualify a
 * heading — the first and last parts just both have to carry text.
 */
export function isPairedHeading(headingText) {
  const parts = headingText.split(PAIR_SEPARATOR);
  return parts.length >= 2 && parts.every((part) => part.trim().length > 0);
}

/**
 * Check one bilingual doc's text for heading parity. Returns problem
 * descriptions ([] when every level-1/2 heading is paired).
 */
export function checkDocParity(relPath, text) {
  const problems = [];
  for (const { level, text: heading } of headingsOf(text)) {
    if (!isPairedHeading(heading)) {
      problems.push(
        `${relPath}: encabezado de nivel ${level} sin par ES/EN: ` +
        `"${'#'.repeat(level)} ${heading}" — usa el formato ` +
        `"English${PAIR_SEPARATOR}Español" (issue #939).`
      );
    }
  }
  return problems;
}

/**
 * Run the gate over every doc in BILINGUAL_DOCS from `root`. Also fails when
 * a listed doc is missing, so the manifest cannot silently rot.
 */
export function checkDocsParity(root = repoRoot) {
  const problems = [];
  for (const relPath of BILINGUAL_DOCS) {
    const full = join(root, relPath);
    if (!existsSync(full)) {
      problems.push(`${relPath}: fichero listado en BILINGUAL_DOCS pero ausente.`);
      continue;
    }
    problems.push(...checkDocParity(relPath, readFileSync(full, 'utf8')));
  }
  return problems;
}

const isMain = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const problems = checkDocsParity();
  if (problems.length === 0) {
    console.log(
      'OK — los ' + BILINGUAL_DOCS.length + ' docs bilingües tienen todos sus ' +
      'encabezados de nivel 1-2 emparejados ES/EN (issue #939).'
    );
    process.exit(0);
  }
  console.error('ERROR: ' + problems.length + ' problema(s) de paridad ES/EN en docs/:');
  for (const p of problems) console.error('  – ' + p);
  process.exit(1);
}

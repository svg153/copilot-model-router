// Issue #541: static anti-XSS guard for the renderer beyond dot notation.
//
// The ESLint `no-restricted-syntax` guard of #522 (see renderer-no-innerhtml
// .test.mjs and the renderer entry in eslint.config.mjs) only catches
// dot-notation sinks: `el.innerHTML = ...` and `insertAdjacentHTML(...)`.
// Known bypasses it cannot see:
//
//   - bracket notation:            el["innerHTML"] / el["outerHTML"]
//   - document.write / writeln
//   - Range.createContextualFragment (parses HTML strings)
//
// This test scans the raw source of model-router/renderer/** and fails on any
// occurrence of those sinks. The "no innerHTML" discipline stays best-effort
// (JS embedded in String.raw template blocks is not linted and is hard to
// scan safely); the real control remains the CSP sha256 pinning (#535).
//
// Patterns allowed to appear in comments/doc strings must be listed in
// DOCUMENTED_EXCEPTIONS below with a per-entry reason — an empty list is the
// expected state (the renderer is clean today).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, sep } from "node:path";

const repoRoot = join(dirname(dirname(fileURLToPath(import.meta.url))), "..");
const rendererDir = join(repoRoot, "model-router", "renderer");

/** Forbidden sink patterns: raw-text regexes, per line. */
const FORBIDDEN_SINKS = [
    {
        name: "bracket-notation innerHTML assignment/read",
        pattern: /\[\s*["']innerHTML["']\s*\]/,
    },
    {
        name: "bracket-notation outerHTML assignment/read",
        pattern: /\[\s*["']outerHTML["']\s*\]/,
    },
    {
        name: "document.write (also matches document.writeln)",
        pattern: /\bdocument\s*\.\s*write/,
    },
    {
        name: "Range.createContextualFragment",
        pattern: /\bcreateContextualFragment\b/,
    },
];

/**
 * Documented exceptions: sinks intentionally mentioned in comments or doc
 * strings. Empty is the expected state. Each entry excuses only the exact
 * line pattern it declares, so a real sink on the same file still fails:
 *
 *   { file: "renderer/x.mjs", name: "<sink name>", linePattern: /…/, reason: "…" }
 *
 * `file` is repo-relative with forward slashes.
 */
const DOCUMENTED_EXCEPTIONS = [];

/** Recursively collect .mjs/.js files under `dir`. */
async function collectSourceFiles(dir) {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...(await collectSourceFiles(full)));
        } else if (entry.name.endsWith(".mjs") || entry.name.endsWith(".js")) {
            out.push(full);
        }
    }
    return out;
}

/**
 * Scan [{ relPath, content }] for forbidden sinks. Returns violation strings
 * "relPath:line: sink name — trimmed line". Exceptions excuse a violation only
 * when file, sink name and line pattern all match the entry.
 */
function findForbiddenSinks(files, exceptions = DOCUMENTED_EXCEPTIONS) {
    const violations = [];
    for (const { relPath, content } of files) {
        content.split(/\r?\n/).forEach((line, index) => {
            for (const sink of FORBIDDEN_SINKS) {
                if (!sink.pattern.test(line)) continue;
                const excused = exceptions.some(
                    (e) =>
                        e.file === relPath &&
                        e.name === sink.name &&
                        e.linePattern.test(line),
                );
                if (!excused) {
                    violations.push(
                        `${relPath}:${index + 1}: forbidden sink "${sink.name}" (issue #541; build DOM with textContent/createElement instead) — ${line.trim()}`,
                    );
                }
            }
        });
    }
    return violations;
}

test("renderer sources contain no forbidden HTML sinks beyond dot notation (issue #541)", async () => {
    const absFiles = await collectSourceFiles(rendererDir);
    assert.ok(absFiles.length > 0, `no renderer sources found under ${rendererDir} — guard would silently pass`);
    const files = await Promise.all(
        absFiles.map(async (full) => ({
            relPath: relative(repoRoot, full).split(sep).join("/"),
            content: await readFile(full, "utf8"),
        })),
    );
    const violations = findForbiddenSinks(files);
    assert.deepEqual(
        violations,
        [],
        `forbidden HTML sink(s) in the renderer:\n${violations.join("\n")}`,
    );
});

test("the sink scanner flags injected forbidden patterns (issue #541 fixture check)", () => {
    // Acceptance criterion #1: injecting each sink into a temporary fixture
    // must be caught — verified here with synthetic file content so the check
    // is deterministic and never touches the real renderer tree.
    const injected = [
        'const el = document.getElementById("out");',
        'el["innerHTML"] = value;',
        "el['outerHTML'] = value;",
        "document.write(value);",
        "document.writeln(value);",
        "range.createContextualFragment(html);",
        "",
    ].join("\n");
    const violations = findForbiddenSinks([{ relPath: "renderer/fixture.mjs", content: injected }]);
    assert.equal(violations.length, 5, `expected 5 violations (one per sink line), got ${violations.length}: ${JSON.stringify(violations)}`);
    assert.ok(violations.every((v) => v.includes("issue #541")), "violations must reference issue #541");
    assert.ok(violations.some((v) => v.includes('renderer/fixture.mjs:2')), "bracket-notation innerHTML not reported with its line");
});

test("the sink scanner stays silent on the safe textContent idiom (issue #541)", () => {
    const safe = [
        "const el = document.getElementById('out');",
        "el.textContent = value;",
        "// Issue #522: never innerHTML — textContent only.",
        "",
    ].join("\n");
    assert.deepEqual(findForbiddenSinks([{ relPath: "renderer/fixture.mjs", content: safe }]), []);
});

test("documented exceptions excuse only their declared line (issue #541)", () => {
    const files = [
        { relPath: "renderer/docs-comment.mjs", content: "// do NOT use document.write here\ndocument.write(payload);\n" },
    ];
    const exceptions = [
        {
            file: "renderer/docs-comment.mjs",
            name: "document.write (also matches document.writeln)",
            linePattern: /^\/\//,
            reason: "the mention is inside a comment, not executable code",
        },
    ];
    const violations = findForbiddenSinks(files, exceptions);
    assert.equal(violations.length, 1, `only the real sink should violate, got: ${JSON.stringify(violations)}`);
    assert.ok(violations[0].startsWith("renderer/docs-comment.mjs:2"), "the excused comment line (line 1) must not be reported; only the real sink on line 2");
});

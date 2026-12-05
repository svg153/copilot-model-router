// Tests para scripts/generate-release-notes.mjs (issue #308).
// Siguen el patrón de update-changelog.test.mjs: un copiado instalado
// (install.ps1) tiene model-router/test/ pero no scripts/, así que el centinela
// de abajo salta estos tests allí y el import permanece perezoso.
//
// Cubren las funciones puras (parseo y agrupación/render) y la resolución de
// sinceDate con su fallback de publishedAt (issue #322). La capa CLI
// (collectChanges) es la única que invoca gh y queda fuera de estos tests;
// su lógica de fecha se prueba vía la función pura resolveSinceDate.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "generate-release-notes.mjs");

const REPO_ONLY_SKIP = existsSync(SCRIPT)
    ? false
    : "installed copy: scripts/generate-release-notes.mjs is not present (repo-only test)";

test("parseLinkedIssues finds closes/fixes/resolves refs and dedups", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseLinkedIssues } = await import("../../scripts/generate-release-notes.mjs");
    assert.deepEqual(parseLinkedIssues("Closes #42"), [42]);
    assert.deepEqual(parseLinkedIssues("Fixes #7 and resolves #9"), [7, 9]);
    assert.deepEqual(parseLinkedIssues("closes #1\ncloses #1"), [1]);
    assert.deepEqual(parseLinkedIssues("fixes https://github.com/o/r/issues/123"), [123]);
    assert.deepEqual(parseLinkedIssues("No magic words here #5"), []);
    assert.deepEqual(parseLinkedIssues(""), []);
    assert.deepEqual(parseLinkedIssues(null), []);
});

test("normalizeLabels accepts strings and {name} objects", { skip: REPO_ONLY_SKIP }, async () => {
    const { normalizeLabels } = await import("../../scripts/generate-release-notes.mjs");
    assert.deepEqual(normalizeLabels(["Bug", { name: "Docs" }, null]), ["bug", "docs"]);
    assert.deepEqual(normalizeLabels(undefined), []);
});

test("resolveCategory maps labels with priority and falls back to other", { skip: REPO_ONLY_SKIP }, async () => {
    const { resolveCategory } = await import("../../scripts/generate-release-notes.mjs");
    assert.equal(resolveCategory(["bug"]), "bug");
    assert.equal(resolveCategory(["enhancement"]), "feature");
    assert.equal(resolveCategory(["documentation"]), "documentation");
    assert.equal(resolveCategory(["refactor"]), "refactoring");
    assert.equal(resolveCategory([]), "other");
    assert.equal(resolveCategory(["weird-label"]), "other");
    // bug gana sobre enhancement (prioridad).
    assert.equal(resolveCategory(["enhancement", "bug"]), "bug");
    // labels de la issue enlazada cuentan igual que los del PR.
    assert.equal(resolveCategory([], ["bug"]), "bug");
});

test("groupChanges buckets PRs by category from PR and issue labels", { skip: REPO_ONLY_SKIP }, async () => {
    const { groupChanges } = await import("../../scripts/generate-release-notes.mjs");
    const prs = [
        { number: 10, title: "feat: alpha", url: "https://github.com/o/r/pull/10", labels: ["enhancement"], linkedIssues: [1] },
        { number: 11, title: "fix: beta", url: "https://github.com/o/r/pull/11", labels: [], linkedIssues: [2] },
        { number: 12, title: "chore: misc", url: "https://github.com/o/r/pull/12", labels: ["chore"], linkedIssues: [] },
    ];
    const issueLabels = { 2: ["bug"] };
    const groups = groupChanges(prs, issueLabels);
    assert.deepEqual(Object.keys(groups).sort(), ["bug", "feature", "other"]);
    assert.equal(groups.feature[0].prNumber, 10);
    assert.deepEqual(groups.feature[0].issues, [{ number: 1, url: "https://github.com/o/r/issues/1" }]);
    assert.equal(groups.bug[0].prNumber, 11);
    assert.equal(groups.other[0].prNumber, 12);
});

test("renderNotes emits grouped ES/EN markdown with links", { skip: REPO_ONLY_SKIP }, async () => {
    const { renderNotes, groupChanges } = await import("../../scripts/generate-release-notes.mjs");
    const groups = groupChanges(
        [
            { number: 10, title: "feat: alpha", url: "https://github.com/o/r/pull/10", labels: ["enhancement"], linkedIssues: [1] },
            { number: 11, title: "fix: beta", url: "https://github.com/o/r/pull/11", labels: ["bug"], linkedIssues: [] },
        ],
        {},
    );
    const md = renderNotes({ version: "v1.1.0", compareUrl: "https://github.com/o/r/compare/v1.0.0...v1.1.0" }, groups, "both");
    assert.ok(md.includes("## Notas de release — v1.1.0"));
    assert.ok(md.includes("### Nuevas funcionalidades"));
    assert.ok(md.includes("### Correcciones"));
    assert.ok(md.includes("## Release notes — v1.1.0"));
    assert.ok(md.includes("### Features"));
    assert.ok(md.includes("- feat: alpha ([#10](https://github.com/o/r/pull/10)) — [#1](https://github.com/o/r/issues/1)"));
    assert.ok(md.includes("**Full Changelog**: https://github.com/o/r/compare/v1.0.0...v1.1.0"));
});

test("renderNotes single language and empty changes", { skip: REPO_ONLY_SKIP }, async () => {
    const { renderNotes } = await import("../../scripts/generate-release-notes.mjs");
    const esOnly = renderNotes({ version: "v2.0.0" }, {}, "es");
    assert.ok(esOnly.includes("## Notas de release — v2.0.0"));
    assert.ok(!esOnly.includes("Release notes"));
    assert.ok(esOnly.includes("Sin cambios registrados"));
    const enEmpty = renderNotes({ version: null }, {}, "en");
    assert.ok(enEmpty.includes("No recorded changes since the last release."));
});

test("renderNotes escapes square brackets in titles", { skip: REPO_ONLY_SKIP }, async () => {
    const { renderNotes, groupChanges } = await import("../../scripts/generate-release-notes.mjs");
    const groups = groupChanges(
        [{ number: 3, title: "fix: [SECURITY] patch", url: "https://github.com/o/r/pull/3", labels: ["bug"], linkedIssues: [] }],
        {},
    );
    const md = renderNotes({ version: "v3.0.0" }, groups, "en");
    assert.ok(md.includes("- fix: (SECURITY) patch ([#3](https://github.com/o/r/pull/3))"));
});

test("end-to-end pure pipeline yields deterministic output", { skip: REPO_ONLY_SKIP }, async () => {
    const { groupChanges, renderNotes } = await import("../../scripts/generate-release-notes.mjs");
    const prs = [
        { number: 1, title: "a", url: "https://github.com/o/r/pull/1", labels: ["bug"], linkedIssues: [5] },
        { number: 2, title: "b", url: "https://github.com/o/r/pull/2", labels: ["docs"], linkedIssues: [] },
    ];
    const issueLabels = { 5: ["bug"] };
    const first = renderNotes({ version: "vX" }, groupChanges(prs, issueLabels), "en");
    const second = renderNotes({ version: "vX" }, groupChanges(prs, issueLabels), "en");
    assert.equal(first, second);
});

// --- Issue #322: resolveSinceDate / fallback de publishedAt ----------------

// Captura los console.warn emitidos durante fn().
function captureWarnings(fn) {
    const original = console.warn;
    const lines = [];
    console.warn = (...args) => lines.push(args.join(" "));
    try {
        return { value: fn(), lines };
    } finally {
        console.warn = original;
    }
}

test("resolveSinceDate: no from => null; fecha explícita pasa tal cual", { skip: REPO_ONLY_SKIP }, async () => {
    const { resolveSinceDate } = await import("../../scripts/generate-release-notes.mjs");
    const lookup = () => { throw new Error("no debe llamarse"); };
    assert.equal(resolveSinceDate(null, lookup), null);
    assert.equal(resolveSinceDate("", lookup), null);
    assert.equal(resolveSinceDate("2026-01-15", lookup), "2026-01-15");
    assert.equal(resolveSinceDate("2026-01-15T10:00:00Z", lookup), "2026-01-15");
});

test("resolveSinceDate: tag publicado resuelve a su fecha, sin aviso", { skip: REPO_ONLY_SKIP }, async () => {
    const { resolveSinceDate } = await import("../../scripts/generate-release-notes.mjs");
    const { value, lines } = captureWarnings(() =>
        resolveSinceDate("v1.0.98", () => "2026-03-04T12:34:56Z", new Date("2026-12-05T00:00:00Z")));
    assert.equal(value, "2026-03-04");
    assert.deepEqual(lines, []);
});

test("resolveSinceDate: release no encontrada => fallback 30 días + aviso exacto", { skip: REPO_ONLY_SKIP }, async () => {
    const { resolveSinceDate, FALLBACK_WINDOW_DAYS } = await import("../../scripts/generate-release-notes.mjs");
    assert.equal(FALLBACK_WINDOW_DAYS, 30);
    const now = new Date("2026-12-05T00:00:00Z");
    const { value, lines } = captureWarnings(() =>
        resolveSinceDate("v9.9.9", () => { throw new Error("gh release view ... falló: release not found"); }, now));
    // Nunca null: ventana acotada a los últimos 30 días (no over-inclusive).
    assert.equal(value, "2026-11-05");
    assert.ok(lines.includes("Warning: publishedAt lookup failed, using 30-day fallback"));
});

test("resolveSinceDate: publishedAt vacío => fallback 30 días + aviso", { skip: REPO_ONLY_SKIP }, async () => {
    const { resolveSinceDate } = await import("../../scripts/generate-release-notes.mjs");
    const now = new Date("2026-12-05T00:00:00Z");
    const { value, lines } = captureWarnings(() => resolveSinceDate("v1.0.0", () => "   ", now));
    assert.equal(value, "2026-11-05");
    assert.ok(lines.some((l) => l.includes("using 30-day fallback")));
});

test("resolveSinceDate: error inesperado se propaga (no se silencia con null)", { skip: REPO_ONLY_SKIP }, async () => {
    const { resolveSinceDate } = await import("../../scripts/generate-release-notes.mjs");
    assert.throws(
        () => resolveSinceDate("v1.0.0", () => { throw new Error("network timeout"); }, new Date("2026-12-05T00:00:00Z")),
        /network timeout/,
    );
});

test("isReleaseNotFoundError distingue not found/404 de otros fallos", { skip: REPO_ONLY_SKIP }, async () => {
    const { isReleaseNotFoundError } = await import("../../scripts/generate-release-notes.mjs");
    assert.ok(isReleaseNotFoundError(new Error("gh release view ... falló: release not found")));
    assert.ok(isReleaseNotFoundError(new Error("HTTP 404: Not Found")));
    assert.ok(!isReleaseNotFoundError(new Error("network timeout")));
    assert.ok(!isReleaseNotFoundError(null));
});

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

// --- Issue #442: extractPrsFromCommits (squash-merge fixture) ---------------

test("extractPrsFromCommits extrae PRs de mensajes squash-merge", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractPrsFromCommits } = await import("../../scripts/generate-release-notes.mjs");
    // Fixture simulando commits squash-merge reales (patrón #442: rango v1.0.134...v1.0.135).
    const squashCommits = [
        "ci: cover npm ecosystem in dependabot (#424) (#432)\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>",
        "ci: surface Node 26 coverage-leg degradation as warning (#425) (#433)\n\nCo-authored-by: Copilot App",
        "ci: expand release paths to scripts and document policy (#427) (#434)\n\nCo-authored-by: Copilot App",
        "test: guard for docs section cross-references in comments (#426) (#435)\n\nCo-authored-by: Copilot App",
        "refactor: split enrichment test suite by group (#431) (#436)\n\nCo-authored-by: Copilot App",
        "refactor: split e2e suite into domain modules (#430) (#437)\n\nCo-authored-by: Copilot App",
        "docs: update CHANGELOG for v1.0.134 [skip ci]",
        "chore(release): v1.0.135 [skip ci]",
    ];
    const result = extractPrsFromCommits(squashCommits);
    // Solo los 6 PRs squash-mergeados, no los chore/docs.
    assert.deepEqual(result, [432, 433, 434, 435, 436, 437]);
});

test("extractPrsFromCommits devuelve array vacío para rango sin PRs", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractPrsFromCommits } = await import("../../scripts/generate-release-notes.mjs");
    // Fixture del rango v1.0.135...v1.0.136: solo commits chore, sin PRs.
    const choreOnly = [
        "docs: update CHANGELOG for v1.0.135 [skip ci]",
        "chore(release): v1.0.136 [skip ci]",
    ];
    const result = extractPrsFromCommits(choreOnly);
    assert.deepEqual(result, []);
});

test("extractPrsFromCommits deduplica y maneja entrada vacía/nula", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractPrsFromCommits } = await import("../../scripts/generate-release-notes.mjs");
    assert.deepEqual(extractPrsFromCommits([]), []);
    assert.deepEqual(extractPrsFromCommits(null), []);
    assert.deepEqual(extractPrsFromCommits(undefined), []);
    // Duplicados: mismo PR aparece dos veces → solo una entrada.
    const dupes = ["fix: thing (#10)", "chore: bump", "fix: thing (#10)"];
    assert.deepEqual(extractPrsFromCommits(dupes), [10]);
});

test("extractPrsFromCommits produce release notes no vacías con fixture squash-merge", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractPrsFromCommits, groupChanges, renderNotes } = await import("../../scripts/generate-release-notes.mjs");
    // Fixture completo: commits squash-merge → PRs → notas no vacías.
    const commits = [
        "ci: cover npm ecosystem in dependabot (#424) (#432)",
        "ci: expand release paths to scripts and document policy (#427) (#434)",
        "refactor: split e2e suite into domain modules (#430) (#437)",
        "chore(release): v1.0.135 [skip ci]",
    ];
    const prNums = extractPrsFromCommits(commits);
    assert.ok(prNums.length > 0, "debe extraer al menos un PR");
    // Simular PRs enriquecidos (sin gh real).
    const prs = prNums.map((n) => ({
        number: n,
        title: `PR #${n}`,
        url: `https://github.com/o/r/pull/${n}`,
        labels: n === 432 ? ["ci"] : [],
        linkedIssues: [],
    }));
    const groups = groupChanges(prs, {});
    const notes = renderNotes({ version: "v1.0.135", compareUrl: "https://github.com/o/r/compare/v1.0.134...v1.0.135" }, groups, "en");
    assert.ok(!notes.includes("No recorded changes"), "no debe decir 'No recorded changes'");
    assert.ok(notes.includes("#432"), "debe listar PR #432");
    assert.ok(notes.includes("#434"), "debe listar PR #434");
    assert.ok(notes.includes("#437"), "debe listar PR #437");
});

// Tests para scripts/lib/merge-log.mjs (issue #543): el parser estructurado
// único que consumen generate-release-notes.mjs y update-changelog.mjs.
// Mismo patrón repo-only que update-changelog.test.mjs: un copiado instalado
// (install.ps1) no trae scripts/, así que el centinela salta estos tests allí.
//
// Cubre los criterios de aceptación de #543: mensajes de PR sin números,
// números fuera de paréntesis, merges squash (incluido doble paréntesis tras
// rebase) y ausencia de over-inclusion sobre un log sintético inusual.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const MODULE = join(REPO_ROOT, "scripts", "lib", "merge-log.mjs");

const REPO_ONLY_SKIP = existsSync(MODULE)
    ? false
    : "installed copy: scripts/lib/merge-log.mjs is not present (repo-only test)";

// --- parseSquashCommitMessage ----------------------------------------------

test("parseSquashCommitMessage: squash merge estándar y con rebase (doble paréntesis)", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseSquashCommitMessage } = await import("../../scripts/lib/merge-log.mjs");
    // Formato real de GitHub: el último (#N) es el PR real en main.
    assert.deepEqual(parseSquashCommitMessage("ci: cover npm ecosystem in dependabot (#424) (#432)"), {
        title: "ci: cover npm ecosystem in dependabot (#424)",
        prNumber: 432,
    });
    assert.deepEqual(parseSquashCommitMessage("fix: simple squash (#7)"), {
        title: "fix: simple squash",
        prNumber: 7,
    });
    // Espacios finales y mensaje multilínea: solo la primera línea cuenta.
    assert.deepEqual(parseSquashCommitMessage("feat: thing (#9)   \n\nCo-authored-by: X"), {
        title: "feat: thing",
        prNumber: 9,
    });
});

test("parseSquashCommitMessage: sin números y números fuera de paréntesis => null", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseSquashCommitMessage } = await import("../../scripts/lib/merge-log.mjs");
    // Mensaje de PR/commit sin ningún número.
    assert.equal(parseSquashCommitMessage("docs: update CHANGELOG for v1.0.134 [skip ci]").prNumber, null);
    assert.equal(parseSquashCommitMessage("chore(release): v1.0.135 [skip ci]").prNumber, null);
    // Números presentes pero fuera de paréntesis: no es squash-merge.
    assert.equal(parseSquashCommitMessage("fix bug 42 in the router").prNumber, null);
    assert.equal(parseSquashCommitMessage("feat: add support for GPT-6 (#sol)").prNumber, null);
    // Paréntesis con texto mezclado y paréntesis vacíos.
    assert.equal(parseSquashCommitMessage("fix: thing (see #5)").prNumber, null);
    assert.equal(parseSquashCommitMessage("fix: thing (#)").prNumber, null);
    // Entrada vacía/nula.
    assert.equal(parseSquashCommitMessage("").prNumber, null);
    assert.equal(parseSquashCommitMessage(null).prNumber, null);
    assert.equal(parseSquashCommitMessage(undefined).prNumber, null);
});

// --- extractPrsFromCommits --------------------------------------------------

test("extractPrsFromCommits: log sintético inusual sin over-inclusion", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractPrsFromCommits } = await import("../../scripts/lib/merge-log.mjs");
    const syntheticLog = [
        // Squash merges reales (formato estándar, con y sin rebase).
        "refactor: split enrichment test suite by group (#431) (#436)",
        "fix: router crash recovery (#401)",
        // Commits que NO son squash-merge y deben quedar fuera.
        "docs: update CHANGELOG for v1.0.160 [skip ci]",
        "chore(release): v1.0.160 [skip ci]",
        // Números fuera de paréntesis (título con número suelto).
        "fix: handle issue 99 timeout (#99 extra)",
        "feat: support models v1.2.3 in router",
        // Título que termina en paréntesis con texto, no con dígitos.
        "feat: add (experimental) mode",
        // Paréntesis con número pero preceded by texto de versión.
        "chore: bump deps (1.0.0)",
    ];
    const result = extractPrsFromCommits(syntheticLog);
    // Solo los dos squash-merge válidos; "(#99 extra)", "(1.0.0)", "(experimental)"
    // y los números sueltos no se incluyen (no over-inclusive).
    assert.deepEqual(result, [436, 401]);
});

test("extractPrsFromCommits: deduplica y tolera listas vacías/nulas", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractPrsFromCommits } = await import("../../scripts/lib/merge-log.mjs");
    assert.deepEqual(extractPrsFromCommits([]), []);
    assert.deepEqual(extractPrsFromCommits(null), []);
    assert.deepEqual(extractPrsFromCommits(undefined), []);
    const dupes = ["fix: thing (#10)", "chore: bump", "fix: thing (#10)"];
    assert.deepEqual(extractPrsFromCommits(dupes), [10]);
});

test("extractPrsFromCommits coincide con el fixture squash-merge de #442", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractPrsFromCommits } = await import("../../scripts/lib/merge-log.mjs");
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
    assert.deepEqual(extractPrsFromCommits(squashCommits), [432, 433, 434, 435, 436, 437]);
});

// --- parseMergedPrBullet ----------------------------------------------------

test("parseMergedPrBullet: bullet estándar de --generate-notes", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseMergedPrBullet } = await import("../../scripts/lib/merge-log.mjs");
    assert.deepEqual(
        parseMergedPrBullet("* feat: alpha thing by @svg153 in https://github.com/o/r/pull/10"),
        { title: "feat: alpha thing", url: "https://github.com/o/r/pull/10", prNumber: 10 },
    );
});

test("parseMergedPrBullet: rechaza líneas que no siguen el formato (sin over-inclusion)", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseMergedPrBullet } = await import("../../scripts/lib/merge-log.mjs");
    // First-time contributor: sin "by @".
    assert.equal(parseMergedPrBullet("* @someone made their first contribution in https://github.com/o/r/pull/11"), null);
    // Título con número pero sin el formato completo.
    assert.equal(parseMergedPrBullet("* fix bug 42 (#42)"), null);
    // URL de issue en lugar de pull.
    assert.equal(parseMergedPrBullet("* feat: x by @a in https://github.com/o/r/issues/5"), null);
    // Líneas irrelevantes.
    assert.equal(parseMergedPrBullet("**Full Changelog**: https://github.com/o/r/compare/v1...v2"), null);
    assert.equal(parseMergedPrBullet("## What's Changed"), null);
    assert.equal(parseMergedPrBullet(""), null);
    assert.equal(parseMergedPrBullet(null), null);
});

// --- parseFullChangelogLine -------------------------------------------------

test("parseFullChangelogLine: extrae la URL de compare o null", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseFullChangelogLine } = await import("../../scripts/lib/merge-log.mjs");
    assert.equal(parseFullChangelogLine("**Full Changelog**: https://github.com/o/r/compare/v1.0.0...v1.0.1"), "https://github.com/o/r/compare/v1.0.0...v1.0.1");
    assert.equal(parseFullChangelogLine("## What's Changed"), null);
    assert.equal(parseFullChangelogLine(null), null);
});

// --- Integración: ambos scripts consumen el módulo único --------------------

test("generate-release-notes reexporta el parser del módulo compartido", { skip: REPO_ONLY_SKIP }, async () => {
    const gen = await import("../../scripts/generate-release-notes.mjs");
    const lib = await import("../../scripts/lib/merge-log.mjs");
    assert.equal(gen.extractPrsFromCommits, lib.extractPrsFromCommits);
    assert.equal(gen.parseSquashCommitMessage, lib.parseSquashCommitMessage);
});

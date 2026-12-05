// Tests for scripts/check-release-integrity.mjs (issue #195). Repo-only, like
// update-changelog.test.mjs: an installed copy has model-router/test/ but no
// scripts/, so the sentinel below skips these tests there and the import stays
// lazy.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-release-integrity.mjs");
const CHANGELOG = join(REPO_ROOT, "CHANGELOG.md");

const REPO_ONLY_SKIP = existsSync(SCRIPT)
    ? false
    : "installed copy: scripts/check-release-integrity.mjs is not present (repo-only test)";

const SUBJECTS = [
    "chore(release): v1.0.34 [skip ci]",
    "fix: unrelated change (#200)",
    "chore(release): v1.0.33 [skip ci]",
    "docs: update CHANGELOG for v1.0.33 [skip ci]",
    "chore(release): v1.0.33 [skip ci]", // duplicate must collapse
];

test("extractReleaseVersions parses bump subjects and dedupes", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractReleaseVersions } = await import("../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractReleaseVersions(SUBJECTS), ["1.0.34", "1.0.33"]);
});

test("extractReleaseVersions ignores the changelog docs commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractReleaseVersions } = await import("../../scripts/check-release-integrity.mjs");
    // "docs: update CHANGELOG for vX" is NOT a release commit.
    assert.deepEqual(extractReleaseVersions(["docs: update CHANGELOG for v1.0.99 [skip ci]"]), []);
});

test("extractRolledBackVersions reads the git revert subject (issue #211)", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRolledBackVersions } = await import("../../scripts/check-release-integrity.mjs");
    assert.deepEqual(
        extractRolledBackVersions([
            'Revert "chore(release): v1.0.2 [skip ci]"',
            "chore(release): v1.0.2 [skip ci]",
            "chore(release): v1.0.1 [skip ci]",
        ]),
        ["1.0.2"],
        "a reverted bump is reported once, and the bump itself is not a rollback",
    );
});

test("extractRolledBackVersions ignores reverts of non-release commits", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRolledBackVersions } = await import("../../scripts/check-release-integrity.mjs");
    assert.deepEqual(
        extractRolledBackVersions([
            'Revert "fix: broken router apply (#212)"',
            "fix: broken router apply (#212)",
        ]),
        [],
    );
});

test("parseChangelogVersions reads the bare versions from ## headings", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseChangelogVersions } = await import("../../scripts/check-release-integrity.mjs");
    const fixture = [
        "# Changelog",
        "",
        "## [1.0.34] - 2026-12-05",
        "",
        "- something ([#116](u))",
        "",
        "## [1.0.32] - 2026-12-05",
        "",
        "## [1.0.4] - 2026-11-12",
        "",
    ].join("\n");
    assert.deepEqual([...parseChangelogVersions(fixture)].sort(), ["1.0.32", "1.0.34", "1.0.4"]);
});

test("findDrift flags a release commit with no tag and no section (the 1.0.33 case)", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../scripts/check-release-integrity.mjs");
    const releases = ["1.0.32", "1.0.33", "1.0.34"];
    const tags = new Set(["1.0.32", "1.0.34"]);
    const cl = new Set(["1.0.32", "1.0.34"]);
    const findings = findDrift(releases, tags, cl, {});
    assert.deepEqual(findings, [{ version: "1.0.33", missingTag: true, missingChangelog: true }]);
});

test("findDrift separates a missing tag from a missing section", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../scripts/check-release-integrity.mjs");
    const findings = findDrift(
        ["1.0.1", "1.0.2"],
        new Set(["1.0.1"]),           // 1.0.2 tag missing
        new Set(["1.0.1", "1.0.2"]),  // 1.0.2 section present
        {},
    );
    assert.deepEqual(findings, [{ version: "1.0.2", missingTag: true, missingChangelog: false }]);
});

test("findDrift clears the drift when the version is exempted", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift, KNOWN_DRIFT } = await import("../../scripts/check-release-integrity.mjs");
    const findings = findDrift(["1.0.33"], new Set(["1.0.32"]), new Set(["1.0.32"]), KNOWN_DRIFT);
    assert.deepEqual(findings, [], "documented baseline must not fail the gate");
});

test("KNOWN_DRIFT baseline is documented in CHANGELOG.md", { skip: REPO_ONLY_SKIP }, async () => {
    const { KNOWN_DRIFT, parseChangelogVersions } = await import("../../scripts/check-release-integrity.mjs");
    const sections = parseChangelogVersions(readFileSync(CHANGELOG, "utf8"));
    for (const version of Object.keys(KNOWN_DRIFT)) {
        assert.ok(sections.has(version), `exempted ${version} must have a documented CHANGELOG section`);
    }
});

// Deterministic git fixture: these CLI tests must not depend on the CI checkout
// depth or which tags were fetched (the matrix test job uses a shallow checkout),
// so they build their own throwaway repo instead of pointing at REPO_ROOT.
function gitFixture(cwd, args) {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
}

function makeReleaseRepo(dir, { versions, tagged, sections, reverted = [] }) {
    gitFixture(dir, ["-c", "init.defaultBranch=main", "init", "-q"]);
    gitFixture(dir, ["config", "user.email", "test@example.com"]);
    gitFixture(dir, ["config", "user.name", "Test"]);
    // Base commit first: the release commits must never be the root commit, or a
    // simulated `git revert` below would have nothing to restore.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }, null, 2) + "\n");
    gitFixture(dir, ["add", "package.json"]);
    gitFixture(dir, ["commit", "-q", "-m", "initial"]);
    for (const v of versions) {
        writeFileSync(join(dir, "package.json"), JSON.stringify({ version: v }, null, 2) + "\n");
        gitFixture(dir, ["add", "package.json"]);
        gitFixture(dir, ["commit", "-q", "-m", `chore(release): v${v} [skip ci]`]);
        if (tagged.includes(v)) gitFixture(dir, ["tag", `v${v}`]);
        // Issue #211 rollback: `git revert` restores the previous version and writes
        // the 'Revert "chore(release): vX.Y.Z [skip ci]"' subject, while the original
        // bump commit stays in history (no history rewrite on main).
        if (reverted.includes(v)) gitFixture(dir, ["revert", "--no-edit", "HEAD"]);
    }
    const body = ["# Changelog", ""];
    for (const v of sections) body.push(`## [${v}] - 2026-12-05`, "", "- x", "");
    writeFileSync(join(dir, "CHANGELOG.md"), body.join("\n"), "utf8");
    return join(dir, "CHANGELOG.md");
}

test("CLI exits 0 when every release commit has a tag and a section", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"], tagged: ["1.0.1", "1.0.2"], sections: ["1.0.1", "1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stdout, /coherentes/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI exits 1 and names the version when a tag is missing", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"], tagged: ["1.0.1"], sections: ["1.0.1", "1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /DRIFT/);
        assert.match(run.stderr, /1\.0\.2/);
        assert.match(run.stderr, /falta tag v1\.0\.2/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Acceptance criterion 3 of issue #211: the workflow's rollback must leave main in
// a state the gate accepts. Simulated end to end with a real `git revert` — a bump
// commit with no tag and no CHANGELOG section, undone by a revert commit.
test("CLI exits 0 after a simulated rollback (bump reverted, tag deleted, no section)", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"],
            tagged: ["1.0.1"],
            sections: ["1.0.1"],
            reverted: ["1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        // The rollback also restored the version the bump commit had written.
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
        assert.equal(pkg.version, "1.0.1", "git revert must put the pre-bump version back on main");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI still fails an un-reverted phantom release (no blanket rollback exemption)", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"], tagged: ["1.0.1"], sections: ["1.0.1"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /falta tag v1\.0\.2/);
        assert.match(run.stderr, /falta sección \[1\.0\.2\]/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Domain: manifest parsing — extractReleaseVersions, extractRolledBackVersions,
// parseChangelogVersions, parseLogRecords, extractReleaseCommits, extractRollbackExemptions.

import { test } from "node:test";
import assert from "node:assert/strict";
import { REPO_ONLY_SKIP } from "./helpers.mjs";

const SUBJECTS = [
    "chore(release): v1.0.34 [skip ci]",
    "fix: unrelated change (#200)",
    "chore(release): v1.0.33 [skip ci]",
    "docs: update CHANGELOG for v1.0.33 [skip ci]",
    "chore(release): v1.0.33 [skip ci]", // duplicate must collapse
];

test("extractReleaseVersions parses bump subjects and dedupes", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractReleaseVersions } = await import("../../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractReleaseVersions(SUBJECTS), ["1.0.34", "1.0.33"]);
});

test("extractReleaseVersions ignores the changelog docs commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractReleaseVersions } = await import("../../../scripts/check-release-integrity.mjs");
    // "docs: update CHANGELOG for vX" is NOT a release commit.
    assert.deepEqual(extractReleaseVersions(["docs: update CHANGELOG for v1.0.99 [skip ci]"]), []);
});

test("extractRolledBackVersions reads the git revert subject (issue #211)", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRolledBackVersions } = await import("../../../scripts/check-release-integrity.mjs");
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
    const { extractRolledBackVersions } = await import("../../../scripts/check-release-integrity.mjs");
    assert.deepEqual(
        extractRolledBackVersions([
            'Revert "fix: broken router apply (#212)"',
            "fix: broken router apply (#212)",
        ]),
        [],
    );
});

test("parseChangelogVersions reads the bare versions from ## headings", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseChangelogVersions } = await import("../../../scripts/check-release-integrity.mjs");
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

test("extractReleaseCommits keeps one entry per bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractReleaseCommits } = await import("../../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractReleaseCommits([
        { sha: "1", subject: 'Revert "chore(release): v1.0.2 [skip ci]"', body: "" },
        { sha: "2", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "3", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "3", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "4", subject: "docs: update CHANGELOG for v1.0.1 [skip ci]", body: "" },
    ]), [
        { version: "1.0.2", sha: "2" },
        { version: "1.0.2", sha: "3" },
    ], "the same version bumped twice yields two entries, duplicate records collapse");
});

test("extractRollbackExemptions binds the rollback to the reverted bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRollbackExemptions } = await import("../../../scripts/check-release-integrity.mjs");
    const A = "1111111111111111111111111111111111111111";
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.2 [skip ci]"', body: `This reverts commit ${A}.\n` },
        { sha: A, subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.1 [skip ci]", body: "" },
    ]), [{ version: "1.0.2", bumpSha: A }]);
});

test("extractRollbackExemptions falls back to the nearest preceding bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRollbackExemptions } = await import("../../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.2 [skip ci]"', body: "" },
        { sha: "aaaa", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
    ]), [{ version: "1.0.2", bumpSha: "aaaa" }],
    "git revert undoes the closest bump of that version below the revert");
});

test("extractRollbackExemptions exempts nothing without a resolvable bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRollbackExemptions } = await import("../../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.7 [skip ci]"', body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
    ]), [], "a revert whose bump commit is not in history must not buy a version-wide exemption");
});

test("extractRollbackExemptions distrusts a revert body naming another version's bump", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRollbackExemptions } = await import("../../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.2 [skip ci]"', body: "This reverts commit bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.\n" },
        { sha: "aaaa", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.1 [skip ci]", body: "" },
    ]), [{ version: "1.0.2", bumpSha: "aaaa" }],
    "the declared sha is only trusted when it really is a bump commit of that version");
});

test("parseLogRecords splits sha, subject and body", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseLogRecords } = await import("../../../scripts/check-release-integrity.mjs");
    const raw = `aaa${"\x1f"}chore(release): v1.0.1 [skip ci]${"\x1f"}${"\x1e"}bbb${"\x1f"}fix: x${"\x1f"}body line\n${"\x1e"}`;
    assert.deepEqual(parseLogRecords(raw), [
        { sha: "aaa", subject: "chore(release): v1.0.1 [skip ci]", body: "" },
        { sha: "bbb", subject: "fix: x", body: "body line\n" },
    ]);
});

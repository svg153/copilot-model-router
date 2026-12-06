// Domain: drift detection, exemptions (isExempted, shaMatches, KNOWN_DRIFT),
// and scoped mode (splitScopedFindings, normalizeScopeVersion).

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ONLY_SKIP, REPO_ROOT, CHANGELOG, repoHistoryState, makeReleaseRepo, gitFixture } from "./helpers.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

test("findDrift flags a release commit with no tag and no section (the 1.0.33 case)", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../../scripts/check-release-integrity.mjs");
    const releases = ["1.0.32", "1.0.33", "1.0.34"];
    const tags = new Set(["1.0.32", "1.0.34"]);
    const cl = new Set(["1.0.32", "1.0.34"]);
    const findings = findDrift(releases, tags, cl, {});
    assert.deepEqual(findings, [{ version: "1.0.33", missingTag: true, missingChangelog: true }]);
});

test("findDrift separates a missing tag from a missing section", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../../scripts/check-release-integrity.mjs");
    const findings = findDrift(
        ["1.0.1", "1.0.2"],
        new Set(["1.0.1"]),           // 1.0.2 tag missing
        new Set(["1.0.1", "1.0.2"]),  // 1.0.2 section present
        {},
    );
    assert.deepEqual(findings, [{ version: "1.0.2", missingTag: true, missingChangelog: false }]);
});

test("findDrift clears the drift of the documented bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift, KNOWN_DRIFT } = await import("../../../scripts/check-release-integrity.mjs");
    const { bumpShas } = KNOWN_DRIFT["1.0.33"];
    const findings = findDrift(
        [{ version: "1.0.33", sha: bumpShas[0] }],
        new Set(["1.0.32"]),
        new Set(["1.0.32"]),
        KNOWN_DRIFT,
    );
    assert.deepEqual(findings, [], "the documented bump commit must not fail the gate");
});

test("findDrift does not extend a commit-bound exemption to another bump commit (issue #232)", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift, KNOWN_DRIFT } = await import("../../../scripts/check-release-integrity.mjs");
    // 1.0.33 is exempted for commit 1bca440. A NEW bump commit reusing the version
    // number is drift again: that stale version-keyed pass was the bug.
    const newcomer = { version: "1.0.33", sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" };
    const findings = findDrift([newcomer], new Set(), new Set(), KNOWN_DRIFT);
    assert.deepEqual(findings, [{ version: "1.0.33", missingTag: true, missingChangelog: true, sha: newcomer.sha }]);
});

test("findDrift keeps the version-bound override as an explicit escape hatch", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../../scripts/check-release-integrity.mjs");
    // --allow-drift style: a bare string exempts the version regardless of commit.
    assert.deepEqual(findDrift(["1.0.9"], new Set(), new Set(), { "1.0.9": "(allowed via --allow-drift)" }), []);
});

test("isExempted binds exemptions to the documented bump SHA", { skip: REPO_ONLY_SKIP }, async () => {
    const { isExempted, shaMatches } = await import("../../../scripts/check-release-integrity.mjs");
    const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const exempt = { "1.0.5": { reason: "rolled back", bumpShas: [A] } };
    assert.equal(isExempted("1.0.5", A, exempt), true, "documented bump commit is exempt");
    assert.equal(isExempted("1.0.5", A.slice(0, 8), exempt), true, "abbreviated sha matches");
    assert.equal(isExempted("1.0.5", B, exempt), false, "another bump commit of the same version is not exempt");
    assert.equal(isExempted("1.0.5", null, exempt), false, "a release with no commit identity gets no exemption");
    assert.equal(isExempted("1.0.5", B, exempt, { tagSha: A }), true, "the tag may carry the documented sha");
    assert.equal(isExempted("1.0.6", A, exempt), false, "a version with no exemption entry is never exempt");
    assert.equal(isExempted("1.0.5", A, { "1.0.5": { reason: "no sha", bumpShas: [] } }), false,
        "an exemption with no documented commit is not a free pass");
    assert.equal(shaMatches(A, A.slice(0, 7)), true);
    assert.equal(shaMatches(A, "abc"), false, "too short to be treated as a sha prefix");
    assert.equal(shaMatches(A, ""), false);
});

test("KNOWN_DRIFT entries are bound to a real bump commit (issue #232)", { skip: REPO_ONLY_SKIP }, async (t) => {
    const { KNOWN_DRIFT, shaMatches } = await import("../../../scripts/check-release-integrity.mjs");
    const gitDir = join(REPO_ROOT, ".git");
    if (!existsSync(gitDir)) return; // installed copy without history
    for (const [version, entry] of Object.entries(KNOWN_DRIFT)) {
        assert.ok(Array.isArray(entry.bumpShas) && entry.bumpShas.length, `${version} must pin its bump commit`);
        const sha = entry.bumpShas[0];
        assert.match(sha, /^[0-9a-f]{7,40}$/, `${version} bump sha must be hex`);
        // The rationale has to name the same commit the entry pins, otherwise the
        // table is self-contradictory even when the objects cannot be inspected.
        const named = String(entry.reason ?? "").match(/\b[0-9a-f]{7,40}\b/)?.[0];
        if (named) assert.ok(shaMatches(sha, named), `${version} reason cites ${named}, not ${sha}`);
        const state = repoHistoryState(sha);
        if (state !== "full") {
            // Shallow CI checkout: the commit was never fetched, so only the
            // structural checks above are possible. A missing object in a repo
            // with full history is a real failure.
            assert.equal(state, "shallow", `${sha} is not in the repository history`);
            t.diagnostic(`skipped commit inspection of ${sha}: shallow checkout (fetch-depth 1)`);
            continue;
        }
        const subject = gitFixture(REPO_ROOT, ["log", "-1", "--pretty=%s", sha]).trim();
        assert.equal(subject, `chore(release): v${version} [skip ci]`,
            `${sha} must be the v${version} bump commit`);
    }
});

test("KNOWN_DRIFT baseline is documented in CHANGELOG.md", { skip: REPO_ONLY_SKIP }, async () => {
    const { KNOWN_DRIFT, parseChangelogVersions } = await import("../../../scripts/check-release-integrity.mjs");
    const sections = parseChangelogVersions(readFileSync(CHANGELOG, "utf8"));
    for (const version of Object.keys(KNOWN_DRIFT)) {
        assert.ok(sections.has(version), `exempted ${version} must have a documented CHANGELOG section`);
    }
});

test("runIntegrity derives the rollback exemption from the reverted bump commit SHA", { skip: REPO_ONLY_SKIP }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const { runIntegrity } = await import("../../../scripts/check-release-integrity.mjs");
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"],
            tagged: ["1.0.1"],
            sections: ["1.0.1"],
            reverted: ["1.0.2"],
        });
        // Newest match first is the revert commit ("Revert \"chore(release): v1.0.2 ...\"");
        // the oldest one is the bump commit itself.
        const bumpSha = gitFixture(dir, ["log", "--reverse", "--format=%H", "--grep=chore(release): v1.0.2"])
            .trim()
            .split(/\r?\n/)[0];
        assert.match(bumpSha, /^[0-9a-f]{40}$/);
        const res = await runIntegrity({ repoRoot: dir, changelogPath: cl, extraAllow: [] });
        assert.equal(res.checked, 2);
        assert.deepEqual(res.rollbackExemptions, [{ version: "1.0.2", bumpSha }]);
        assert.deepEqual(res.findings, []);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a documented bump SHA exempts only that commit, not the version", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../../scripts/check-release-integrity.mjs");
    const exempt = { "1.0.2": { reason: "test", bumpShas: ["abc1234567890abc1234"] } };
    const rollback = [
        { version: "1.0.2", sha: "abc1234567890abc1234" },
        { version: "1.0.1", sha: "eee11112222333344445555" },
    ];
    assert.deepEqual(findDrift(rollback, ["1.0.1"], ["1.0.1"], exempt), []);
    // Same version bumped again by a DIFFERENT commit: that attempt is unexamined.
    const respawned = [
        { version: "1.0.2", sha: "abc1234567890abc1234" },
        { version: "1.0.2", sha: "def99998888777766665555" },
        { version: "1.0.1", sha: "eee11112222333344445555" },
    ];
    assert.deepEqual(
        findDrift(respawned, ["1.0.1"], ["1.0.1"], exempt).map((f) => [f.version, f.sha]),
        [["1.0.2", "def99998888777766665555"]],
    );
});

test("a version whose exemption documents no SHA is never exempted", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../../scripts/check-release-integrity.mjs");
    const exempt = { "1.0.2": { reason: "legacy entry with no documented bump", bumpShas: [] } };
    const releases = [
        { version: "1.0.2", sha: "abc1234567890abc1234" },
        { version: "1.0.1", sha: "eee11112222333344445555" },
    ];
    assert.deepEqual(
        findDrift(releases, ["1.0.1"], ["1.0.1"], exempt).map((f) => f.version),
        ["1.0.2"],
    );
});

test("the tag commit SHA also satisfies the exemption", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../../scripts/check-release-integrity.mjs");
    const exempt = { "1.0.2": { reason: "test", bumpShas: ["abc1234567890abc1234"] } };
    const releases = [{ version: "1.0.2", sha: "def99998888777766665555" }];
    // Without tag knowledge the second attempt is reported ...
    assert.equal(findDrift(releases, [], [], exempt).length, 1);
    // ... but if the tag points at the documented commit, the release is real.
    assert.deepEqual(findDrift(releases, ["1.0.2"], ["1.0.2"], exempt, { "1.0.2": "abc12345678" }), []);
});

test("splitScopedFindings partitions findings by the scoped version", async () => {
    const { splitScopedFindings } = await import("../../../scripts/check-release-integrity.mjs");
    const findings = [
        { kind: "drift", version: "1.0.2", missingTag: true, missingChangelog: false, sha: "aaa" },
        { kind: "drift", version: "1.0.1", missingTag: false, missingChangelog: true, sha: "bbb" },
        { kind: "orphan", version: "0.9.9", sha: "ccc" },
        { kind: "wrong-tree", version: "1.0.0", sha: "ddd", treeVersion: "1.0.1" },
    ];
    const { scoped, warnings } = splitScopedFindings(findings, "1.0.2");
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].version, "1.0.2");
    assert.equal(warnings.length, 3);
    assert.deepEqual(warnings.map((w) => w.version), ["1.0.1", "0.9.9", "1.0.0"]);
});

test("normalizeScopeVersion accepts bare and v-prefixed semver, rejects junk", async () => {
    const { normalizeScopeVersion } = await import("../../../scripts/check-release-integrity.mjs");
    assert.equal(normalizeScopeVersion("1.0.85"), "1.0.85");
    assert.equal(normalizeScopeVersion("v1.0.85"), "1.0.85");
    assert.equal(normalizeScopeVersion("  V1.0.85 "), "1.0.85");
    assert.equal(normalizeScopeVersion("1.0"), null);
    assert.equal(normalizeScopeVersion("v2-beta"), null);
    assert.equal(normalizeScopeVersion("latest"), null);
    assert.equal(normalizeScopeVersion(null), null);
});

test("splitScopedFindings treats a nullish scope as no match (all warnings)", async () => {
    const { splitScopedFindings } = await import("../../../scripts/check-release-integrity.mjs");
    const { scoped, warnings } = splitScopedFindings([{ version: "1.0.85" }], null);
    assert.equal(scoped.length, 0);
    assert.equal(warnings.length, 1);
    assert.equal(splitScopedFindings(null, "1.0.85").scoped.length, 0);
});

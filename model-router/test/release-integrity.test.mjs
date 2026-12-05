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

test("findDrift clears the drift of the documented bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift, KNOWN_DRIFT } = await import("../../scripts/check-release-integrity.mjs");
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
    const { findDrift, KNOWN_DRIFT } = await import("../../scripts/check-release-integrity.mjs");
    // 1.0.33 is exempted for commit 1bca440. A NEW bump commit reusing the version
    // number is drift again: that stale version-keyed pass was the bug.
    const newcomer = { version: "1.0.33", sha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" };
    const findings = findDrift([newcomer], new Set(), new Set(), KNOWN_DRIFT);
    assert.deepEqual(findings, [{ version: "1.0.33", missingTag: true, missingChangelog: true, sha: newcomer.sha }]);
});

test("findDrift keeps the version-bound override as an explicit escape hatch", { skip: REPO_ONLY_SKIP }, async () => {
    const { findDrift } = await import("../../scripts/check-release-integrity.mjs");
    // --allow-drift style: a bare string exempts the version regardless of commit.
    assert.deepEqual(findDrift(["1.0.9"], new Set(), new Set(), { "1.0.9": "(allowed via --allow-drift)" }), []);
});

test("isExempted binds exemptions to the documented bump SHA", { skip: REPO_ONLY_SKIP }, async () => {
    const { isExempted, shaMatches } = await import("../../scripts/check-release-integrity.mjs");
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

test("extractReleaseCommits keeps one entry per bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractReleaseCommits } = await import("../../scripts/check-release-integrity.mjs");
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
    const { extractRollbackExemptions } = await import("../../scripts/check-release-integrity.mjs");
    const A = "1111111111111111111111111111111111111111";
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.2 [skip ci]"', body: `This reverts commit ${A}.\n` },
        { sha: A, subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.1 [skip ci]", body: "" },
    ]), [{ version: "1.0.2", bumpSha: A }]);
});

test("extractRollbackExemptions falls back to the nearest preceding bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRollbackExemptions } = await import("../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.2 [skip ci]"', body: "" },
        { sha: "aaaa", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
    ]), [{ version: "1.0.2", bumpSha: "aaaa" }],
    "git revert undoes the closest bump of that version below the revert");
});

test("extractRollbackExemptions exempts nothing without a resolvable bump commit", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRollbackExemptions } = await import("../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.7 [skip ci]"', body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
    ]), [], "a revert whose bump commit is not in history must not buy a version-wide exemption");
});

test("extractRollbackExemptions distrusts a revert body naming another version's bump", { skip: REPO_ONLY_SKIP }, async () => {
    const { extractRollbackExemptions } = await import("../../scripts/check-release-integrity.mjs");
    assert.deepEqual(extractRollbackExemptions([
        { sha: "cccc", subject: 'Revert "chore(release): v1.0.2 [skip ci]"', body: "This reverts commit bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.\n" },
        { sha: "aaaa", subject: "chore(release): v1.0.2 [skip ci]", body: "" },
        { sha: "bbbb", subject: "chore(release): v1.0.1 [skip ci]", body: "" },
    ]), [{ version: "1.0.2", bumpSha: "aaaa" }],
    "the declared sha is only trusted when it really is a bump commit of that version");
});

test("parseLogRecords splits sha, subject and body", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseLogRecords } = await import("../../scripts/check-release-integrity.mjs");
    const raw = `aaa${"\x1f"}chore(release): v1.0.1 [skip ci]${"\x1f"}${"\x1e"}bbb${"\x1f"}fix: x${"\x1f"}body line\n${"\x1e"}`;
    assert.deepEqual(parseLogRecords(raw), [
        { sha: "aaa", subject: "chore(release): v1.0.1 [skip ci]", body: "" },
        { sha: "bbb", subject: "fix: x", body: "body line\n" },
    ]);
});

// The test-suite job checks out the repository with the default fetch-depth (1),
// so the historical bump commits are not present in the CI clone while they are
// in a full local checkout. This helper distinguishes the two cases: a shallow
// repository means "the object was never fetched", anything else means the commit
// really is missing and the exemption table is wrong.
function repoHistoryState(sha) {
    const probe = spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: REPO_ROOT, encoding: "utf8" });
    if (probe.status === 0) return "full";
    const shallow = spawnSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: REPO_ROOT, encoding: "utf8" });
    return shallow.stdout.trim() === "true" ? "shallow" : "missing";
}

test("KNOWN_DRIFT entries are bound to a real bump commit (issue #232)", { skip: REPO_ONLY_SKIP }, async (t) => {
    const { KNOWN_DRIFT, shaMatches } = await import("../../scripts/check-release-integrity.mjs");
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

function makeReleaseRepo(dir, { versions, tagged, sections, reverted = [], reland = [], relandTagged = [] }) {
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
        // Issue #232 scenario: the version is released again after being rolled
        // back. Unless it is in `relandTagged`, the second attempt is a phantom:
        // a new bump commit whose tag/section never landed.
        if (reland.includes(v)) {
            writeFileSync(join(dir, "package.json"), JSON.stringify({ version: v }, null, 2) + "\n");
            gitFixture(dir, ["add", "package.json"]);
            gitFixture(dir, ["commit", "-q", "-m", `chore(release): v${v} [skip ci]`]);
            if (relandTagged.includes(v)) gitFixture(dir, ["tag", `v${v}`]);
        }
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

// --- Issue #232: exemptions are bound to the documented bump COMMIT, not to the version ---

test("runIntegrity derives the rollback exemption from the reverted bump commit SHA", { skip: REPO_ONLY_SKIP }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const { runIntegrity } = await import("../../scripts/check-release-integrity.mjs");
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
    const { findDrift } = await import("../../scripts/check-release-integrity.mjs");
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
    const { findDrift } = await import("../../scripts/check-release-integrity.mjs");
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
    const { findDrift } = await import("../../scripts/check-release-integrity.mjs");
    const exempt = { "1.0.2": { reason: "test", bumpShas: ["abc1234567890abc1234"] } };
    const releases = [{ version: "1.0.2", sha: "def99998888777766665555" }];
    // Without tag knowledge the second attempt is reported ...
    assert.equal(findDrift(releases, [], [], exempt).length, 1);
    // ... but if the tag points at the documented commit, the release is real.
    assert.deepEqual(findDrift(releases, ["1.0.2"], ["1.0.2"], exempt, { "1.0.2": "abc12345678" }), []);
});

test("CLI passes on a simulated rollback and reports the SHA-bound exemption", { skip: REPO_ONLY_SKIP }, () => {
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
        assert.match(run.stdout, /1\.0\.2@[0-9a-f]{8}/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI passes when an exempted version is released again with complete artifacts", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"],
            tagged: ["1.0.1"],
            sections: ["1.0.1", "1.0.2"],
            reverted: ["1.0.2"],
            reland: ["1.0.2"],
            relandTagged: ["1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI fails when an exempted version reappears without its documented bump SHA", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"],
            tagged: ["1.0.1"],
            sections: ["1.0.1"],
            reverted: ["1.0.2"],
            reland: ["1.0.2"],
        });
        const respawnSha = gitFixture(dir, ["rev-parse", "HEAD"]);
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /1\.0\.2/);
        assert.ok(
            run.stderr.includes(respawnSha.slice(0, 8)),
            `stderr should name the new bump commit ${respawnSha}:\n${run.stderr}`,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ── issue #248: tag-side anomaly detection ────────────────────────────────────

test("findOrphanTags reports a tag whose commit is unreachable from HEAD", async () => {
    const { findOrphanTags } = await import("../../scripts/check-release-integrity.mjs");
    const reachable = new Set(["deadbeef00000000000000000000000000000000"]);
    assert.deepEqual(
        findOrphanTags({ "1.0.99": "cafebabedeadbeefcafebabe", "1.0.2": "deadbeef00000000000000000000000000000000" }, reachable),
        [{ kind: "orphan", version: "1.0.99", sha: "cafebabedeadbeefcafebabe" }],
    );
});

test("findWrongTreeTags reports a tag whose tree declares a different version", async () => {
    const { findWrongTreeTags } = await import("../../scripts/check-release-integrity.mjs");
    const tv = {
        "deadbeef00000000000000000000000000000000": "1.0.2",
        "cafebabedeadbeefcafebabe": "1.0.3",
    };
    assert.deepEqual(
        findWrongTreeTags({ "1.0.99": "cafebabedeadbeefcafebabe", "1.0.2": "deadbeef00000000000000000000000000000000" }, tv),
        [{ kind: "wrong-tree", version: "1.0.99", sha: "cafebabedeadbeefcafebabe", treeVersion: "1.0.3" }],
    );
});

test("CLI exits 1 and reports an orphan tag (issue #248)", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1"],
            tagged: ["1.0.1"],
            sections: ["1.0.1"],
        });
        // Simulate round-10 v1.0.77 scenario: tag on an unreachable commit.
        gitFixture(dir, ["checkout", "-q", "-b", "orphan-line"]);
        writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.9" }, null, 2) + "\n");
        gitFixture(dir, ["add", "package.json"]);
        gitFixture(dir, ["commit", "-q", "-m", "chore(release): v1.0.9 [skip ci]"]);
        gitFixture(dir, ["tag", "v1.0.9"]);
        gitFixture(dir, ["checkout", "-q", "main"]);
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /huérfano/);
        assert.match(run.stderr, /v1\.0\.9/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI exits 1 and reports a tag pointing at a wrong tree (issue #248)", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"],
            tagged: ["1.0.1", "1.0.2"],
            sections: ["1.0.1", "1.0.2"],
        });
        // Move v1.0.1 tag to HEAD (which is the v1.0.2 bump → tree says 1.0.2).
        gitFixture(dir, ["tag", "-d", "v1.0.1"]);
        gitFixture(dir, ["tag", "v1.0.1", "HEAD"]);
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /wrong tree/);
        assert.match(run.stderr, /v1\.0\.1/);
        assert.match(run.stderr, /1\.0\.2/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI reports an orphan PRE-RELEASE tag (issue #274: scan covers all v* tags)", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1"],
            tagged: ["1.0.1"],
            sections: ["1.0.1"],
        });
        // v1.0.99-rc1 is not strict semver, so isReleaseTagName drops it from
        // version comparison, but the broadened scan must still catch it as an
        // orphan: it points at an unreachable branch tip.
        gitFixture(dir, ["checkout", "-q", "-b", "rc-line"]);
        writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.99-rc1" }, null, 2) + "\n");
        gitFixture(dir, ["add", "package.json"]);
        gitFixture(dir, ["commit", "-q", "-m", "chore(release): v1.0.99-rc1 [skip ci]"]);
        gitFixture(dir, ["tag", "v1.0.99-rc1"]);
        gitFixture(dir, ["checkout", "-q", "main"]);
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /huérfano/);
        assert.match(run.stderr, /v1\.0\.99-rc1/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI ignores a JUNK orphan tag in the scan (issue #274: vfoo stays excluded)", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1"],
            tagged: ["1.0.1"],
            sections: ["1.0.1"],
        });
        // "vfoo" starts with v but has no digit, so the broad scan predicate
        // rejects it; the gate must stay green despite the unreachable junk tag.
        gitFixture(dir, ["checkout", "-q", "-b", "junk-line"]);
        writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }, null, 2) + "\n");
        gitFixture(dir, ["add", "package.json"]);
        gitFixture(dir, ["commit", "-q", "-m", "junk"]);
        gitFixture(dir, ["tag", "vfoo"]);
        gitFixture(dir, ["checkout", "-q", "main"]);
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assert.ok(!run.stderr.includes("vfoo"), `vfoo must not be scanned:\n${run.stderr}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI passes on the real repository state, including the repaired v1.0.77 (issue #248)", { skip: REPO_ONLY_SKIP }, (t) => {
    // Acceptance criterion: the gate keeps passing against the actual history —
    // every tag (76 as of this issue) is reachable from HEAD and its tree
    // declares the tagged version. But like the fixture-based CLI tests below,
    // the real-repo check must not depend on the CI checkout depth or which
    // tags were fetched: the matrix job uses a shallow clone with no tags, in
    // which the gate's view of the release history is incomplete by design.
    // So it only runs on a full checkout (the dedicated release-integrity CI
    // job uses fetch-depth 0 + fetch-tags; local clones fetch tags too).
    const shallow = spawnSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: REPO_ROOT, encoding: "utf8" });
    if (shallow.stdout.trim() === "true") {
        t.diagnostic("skipped real-repo gate check: shallow CI checkout (fetch-depth 1, no tags)");
        return;
    }
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /coherentes/);
});

// ── isReleaseTagName: strict semver tag filter (issue #262) ───────────────────
// The gate used to accept any tag starting with "v", which let junk like "vfoo"
// or "v2-beta" pollute the tag-side anomaly detection and version lookups. The
// strict predicate keeps only vMAJOR.MINOR.PATCH.

test("isReleaseTagName accepts well-formed v1.0.x release tags", { skip: REPO_ONLY_SKIP }, async () => {
    const { isReleaseTagName } = await import("../../scripts/check-release-integrity.mjs");
    for (const name of ["v1.0.0", "v1.0.33", "v1.0.77", "v0.1.2", "v12.30.7"]) {
        assert.equal(isReleaseTagName(name), true, `expected ${name} to be a release tag`);
    }
});

test("isReleaseTagName rejects pre-release, junk and non-semver tags", { skip: REPO_ONLY_SKIP }, async () => {
    const { isReleaseTagName } = await import("../../scripts/check-release-integrity.mjs");
    for (const name of ["v2-beta", "vfoo", "v1.0", "v1.0.0-beta.1", "v1.0.0+build", "release-1", "1.0.0", "v", "v1.0.0.0", ""]) {
        assert.equal(isReleaseTagName(name), false, `expected ${JSON.stringify(name)} to be rejected`);
    }
});

test("isReleaseTagName ignores surrounding whitespace and nullish input", { skip: REPO_ONLY_SKIP }, async () => {
    const { isReleaseTagName } = await import("../../scripts/check-release-integrity.mjs");
    assert.equal(isReleaseTagName("  v1.0.5  "), true);
    assert.equal(isReleaseTagName(null), false);
    assert.equal(isReleaseTagName(undefined), false);
});

// ── isScannableTagName: broad tag-scan filter (issue #274) ────────────────────
// Orphan / wrong-tree monitoring must cover EVERY version-shaped tag, including
// pre-release and build suffixes that strict semver drops; version comparison
// still uses isReleaseTagName. Junk tags stay out.

test("isScannableTagName accepts pre-release and build tags strict semver rejects", async () => {
    const { isScannableTagName, isReleaseTagName } = await import("../../scripts/check-release-integrity.mjs");
    for (const name of ["v1.0.99-rc1", "v1.0.0-beta.1", "v1.0.0+build", "v2.0.0-alpha+exp", "v1.0.0", "v12.30.7"]) {
        assert.equal(isScannableTagName(name), true, `expected ${name} to be scanned`);
    }
    // Sanity: these pre-release/build shapes are NOT release tags, so the broad
    // scan predicate is strictly wider than the strict one.
    assert.equal(isReleaseTagName("v1.0.99-rc1"), false);
    assert.equal(isReleaseTagName("v1.0.0+build"), false);
});

test("isScannableTagName rejects junk and non-v-prefixed tags", async () => {
    const { isScannableTagName } = await import("../../scripts/check-release-integrity.mjs");
    for (const name of ["vfoo", "release-1", "1.0.0", "v", "v-beta", "", "ver1.0.0"]) {
        assert.equal(isScannableTagName(name), false, `expected ${JSON.stringify(name)} to be rejected`);
    }
});

test("isScannableTagName trims whitespace and tolerates nullish input", async () => {
    const { isScannableTagName } = await import("../../scripts/check-release-integrity.mjs");
    assert.equal(isScannableTagName("  v1.0.99-rc1  "), true);
    assert.equal(isScannableTagName(null), false);
    assert.equal(isScannableTagName(undefined), false);
});

// --- Issue #263: scoped mode — the always() post-push gate distinguishes the
// current bump's drift from pre-existing or foreign drift ---

test("splitScopedFindings partitions findings by the scoped version", async () => {
    const { splitScopedFindings } = await import("../../scripts/check-release-integrity.mjs");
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
    const { normalizeScopeVersion } = await import("../../scripts/check-release-integrity.mjs");
    assert.equal(normalizeScopeVersion("1.0.85"), "1.0.85");
    assert.equal(normalizeScopeVersion("v1.0.85"), "1.0.85");
    assert.equal(normalizeScopeVersion("  V1.0.85 "), "1.0.85");
    assert.equal(normalizeScopeVersion("1.0"), null);
    assert.equal(normalizeScopeVersion("v2-beta"), null);
    assert.equal(normalizeScopeVersion("latest"), null);
    assert.equal(normalizeScopeVersion(null), null);
});

test("splitScopedFindings treats a nullish scope as no match (all warnings)", async () => {
    const { splitScopedFindings } = await import("../../scripts/check-release-integrity.mjs");
    const { scoped, warnings } = splitScopedFindings([{ version: "1.0.85" }], null);
    assert.equal(scoped.length, 0);
    assert.equal(warnings.length, 1);
    assert.equal(splitScopedFindings(null, "1.0.85").scoped.length, 0);
});

test("CLI exits 0 when foreign drift exists but the scoped version is clean", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        // 1.0.1 carries a bump commit with no tag: pre-existing drift, OUT of scope.
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"], tagged: ["1.0.2"], sections: ["1.0.1", "1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl, "--scope-to", "1.0.2"], { encoding: "utf8" });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stdout, /fuera del scope/);
        assert.match(run.stdout, /1\.0\.1/);
        assert.match(run.stdout, /v1\.0\.2 coherente/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Issue #276: the scoped success message must surface active exemptions, the
// same way the unscoped success message does, so a green scoped run never hides
// a documented rollback exemption from the reader.
test("CLI scoped success reports active exemptions in the summary", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        // 1.0.2 was rolled back (bump reverted, tag gone): a SHA-bound exemption.
        // Scoping to the coherent 1.0.1 leaves scoped drift empty and must pass,
        // while naming the 1.0.2 exemption in the success line.
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"],
            tagged: ["1.0.1"],
            sections: ["1.0.1"],
            reverted: ["1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl, "--scope-to", "1.0.1"], { encoding: "utf8" });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stdout, /v1\.0\.1 coherente/);
        assert.match(run.stdout, /exenciones documentadas:.*1\.0\.2@[0-9a-f]{8}/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI still fails on drift belonging to the scoped version", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        // 1.0.2 is the version the release bumped and it lacks its tag: IN scope.
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"], tagged: ["1.0.1"], sections: ["1.0.1", "1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl, "--scope-to", "v1.0.2"], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /DRIFT del bump actual v1\.0\.2/);
        assert.match(run.stderr, /falta tag v1\.0\.2/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Issue #272: on CI (GITHUB_ACTIONS=true), out-of-scope findings are emitted as
// ::warning:: GitHub annotations (format `::warning file=...::version=<v>
// kind=<k>`) instead of the local readable text, so they show in the check
// summary while the scoped run stays green (exit 0).
test("CLI emits out-of-scope findings as ::warning:: annotations on CI", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        // 1.0.1 carries a bump commit with no tag: pre-existing drift, OUT of scope.
        const cl = makeReleaseRepo(dir, {
            versions: ["1.0.1", "1.0.2"], tagged: ["1.0.2"], sections: ["1.0.1", "1.0.2"],
        });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl, "--scope-to", "1.0.2"], {
            encoding: "utf8",
            env: { ...process.env, GITHUB_ACTIONS: "true" },
        });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stdout, /::warning file=scripts\/check-release-integrity\.mjs::version=1\.0\.1 kind=drift/);
        // Local readable text is NOT used on CI.
        assert.doesNotMatch(run.stdout, /falta tag v1\.0\.1/);
        // The scoped version stays coherent and green.
        assert.match(run.stdout, /v1\.0\.2 coherente/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Issue #272: in CI mode an out-of-scope orphan/wrong-tree finding still keeps
// its category in the annotation's kind= field.
test("CLI annotation carries the finding kind on CI", async () => {
    const { formatWarningAnnotation, findingKind } = await import("../../scripts/check-release-integrity.mjs");
    assert.equal(findingKind({ version: "1.0.1", missingTag: true }), "drift");
    assert.equal(findingKind({ kind: "orphan", version: "0.9.9" }), "orphan");
    assert.equal(findingKind({ kind: "wrong-tree", version: "1.0.0" }), "wrong-tree");
    assert.equal(
        formatWarningAnnotation({ version: "1.0.1", missingTag: true }),
        "::warning file=scripts/check-release-integrity.mjs::version=1.0.1 kind=drift",
    );
    assert.equal(
        formatWarningAnnotation({ kind: "orphan", version: "0.9.9" }),
        "::warning file=scripts/check-release-integrity.mjs::version=0.9.9 kind=orphan",
    );
});

test("CLI rejects an invalid --scope-to value", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, { versions: ["1.0.1"], tagged: ["1.0.1"], sections: ["1.0.1"] });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl, "--scope-to", "latest"], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /--scope-to expects a version like 1\.2\.3/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Issue #275: a value-taking flag passed with no value is a hard usage error
// (exit 2, clear stderr), never a silent degrade to "no scope" nor an opaque
// resolve(undefined) TypeError.
test("CLI exits 2 when --scope-to is passed with no value", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, { versions: ["1.0.1"], tagged: ["1.0.1"], sections: ["1.0.1"] });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", cl, "--scope-to"], { encoding: "utf8" });
        assert.equal(run.status, 2, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /--scope-to requires a value/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI exits 2 when --changelog is passed with no value", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        makeReleaseRepo(dir, { versions: ["1.0.1"], tagged: ["1.0.1"], sections: ["1.0.1"] });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog"], { encoding: "utf8" });
        assert.equal(run.status, 2, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /--changelog requires a value/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// The value must not be another flag: `--scope-to --changelog x` means the
// scope value is missing, not "--changelog".
test("CLI exits 2 when --scope-to is followed by another flag", { skip: REPO_ONLY_SKIP }, () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-integrity-"));
    try {
        const cl = makeReleaseRepo(dir, { versions: ["1.0.1"], tagged: ["1.0.1"], sections: ["1.0.1"] });
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--scope-to", "--changelog", cl], { encoding: "utf8" });
        assert.equal(run.status, 2, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /--scope-to requires a value/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ── issue #295 purity requirement (PR #301 review follow-up) ──────────────────
// checkReleaseIntegrity must be the pure core of the gate: it consumes the
// already-read data passed as parameters and performs no filesystem or git I/O.
// These fixtures use versions that cannot exist in the real repository, so any
// hidden default read (CHANGELOG, tags, rev-list) would change the result.

test("checkReleaseIntegrity is pure: synthetic inputs yield drift/orphan/wrong-tree without I/O", { skip: REPO_ONLY_SKIP }, async () => {
    const { checkReleaseIntegrity } = await import("../../scripts/check-release-integrity.mjs");
    const A = "9999999999999999999999999999999999999901";
    const B = "9999999999999999999999999999999999999902";
    const res = checkReleaseIntegrity({
        changelogText: "## [9.9.1] - synthetic\n",
        records: [
            { sha: A, subject: "chore(release): v9.9.1 [skip ci]", body: "" },
            { sha: B, subject: "chore(release): v9.9.2 [skip ci]", body: "" },
        ],
        tagVersions: ["9.9.1", "9.9.3"],
        tagShas: { "9.9.1": A, "9.9.2": B, "9.9.3": "8888888888888888888888888888888888888888" },
        headShas: [A, B],
        treeVersions: { [A]: "9.9.1", [B]: "9.9.7" },
    });
    assert.equal(res.checked, 2, "release commits come from the records parameter");
    assert.deepEqual(
        res.findings,
        [
            { version: "9.9.2", missingTag: true, missingChangelog: true, sha: B },
            { kind: "orphan", version: "9.9.3", sha: "8888888888888888888888888888888888888888" },
            { kind: "wrong-tree", version: "9.9.2", sha: B, treeVersion: "9.9.7" },
        ],
        "drift, orphan and wrong-tree all derive from the parameters alone",
    );
});

test("checkReleaseIntegrity applies rollback, known-drift and extraAllow exemptions purely", { skip: REPO_ONLY_SKIP }, async () => {
    const { checkReleaseIntegrity } = await import("../../scripts/check-release-integrity.mjs");
    const A = "7777777777777777777777777777777777777701";
    const R = "7777777777777777777777777777777777777702";
    const res = checkReleaseIntegrity({
        changelogText: "",
        records: [
            { sha: R, subject: 'Revert "chore(release): v9.8.1 [skip ci]"', body: "This reverts commit " + A + ".\n" },
            { sha: A, subject: "chore(release): v9.8.1 [skip ci]", body: "" },
            { sha: "7777777777777777777777777777777777777703", subject: "chore(release): v9.8.2 [skip ci]", body: "" },
            { sha: "7777777777777777777777777777777777777704", subject: "chore(release): v9.8.9 [skip ci]", body: "" },
        ],
        tagVersions: [],
        tagShas: {},
        headShas: [R, A],
        extraAllow: ["9.8.9"],
        knownDrift: { "9.8.2": { reason: "synthetic documented drift", bumpShas: ["7777777777777777777777777777777777777703"] } },
    });
    // 9.8.1 exempt via the synthetic rollback record, 9.8.2 via the injected
    // knownDrift table, 9.8.9 via extraAllow: the gate sees no drift at all,
    // and the built-in KNOWN_DRIFT (1.0.33) is untouched.
    assert.deepEqual(res.findings, []);
    assert.deepEqual(res.rollbackExemptions, [{ version: "9.8.1", bumpSha: A }]);
    assert.ok(res.exempted.includes("9.8.1") && res.exempted.includes("9.8.2") && res.exempted.includes("9.8.9"));
    assert.ok(!res.exempted.includes("1.0.33"), "knownDrift parameter overrides the built-in table");
});

test("checkReleaseIntegrity with no arguments reads nothing (no default I/O)", { skip: REPO_ONLY_SKIP }, async () => {
    const { checkReleaseIntegrity } = await import("../../scripts/check-release-integrity.mjs");
    // A pure core must tolerate empty input: no CHANGELOG read, no git call.
    const res = checkReleaseIntegrity();
    assert.deepEqual(res.findings.filter((f) => !f.kind), [], "no release commits means no drift findings");
    assert.equal(res.checked, 0);
});

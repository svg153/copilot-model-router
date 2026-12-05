// Checkout-skew orphan-tag exemption (PR #318, follow-up to issue #310).
//
// The auto-release bot pushes a bump commit together with its `vX.Y.Z` tag to
// the remote. A PR branch whose base commit predates that merge sees the tag as
// unreachable from HEAD, and the strict issue-#248 orphan check flags it as
// DRIFT even though the release really was published. That false positive blocks
// the merge. These tests pin the new criterion:
//   - a release tag that is unreachable from HEAD but whose commit is published
//     on the remote (present in `git ls-remote --tags`) is NOT drift;
//   - a release tag that is unreachable from HEAD AND absent from the remote
//     (a stale/hand-made local tag) IS drift and still fails the gate.
//
// Repo-only, like release-integrity.test.mjs: an installed copy has
// model-router/test/ but no scripts/, so REPO_ONLY_SKIP guards it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-release-integrity.mjs");

const REPO_ONLY_SKIP = existsSync(SCRIPT)
    ? false
    : "installed copy: scripts/check-release-integrity.mjs is not present (repo-only test)";

function gitFixture(cwd, args) {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
}

// Builds a throwaway repo whose HEAD is `main` (one clean release 1.0.1, fully
// consistent) plus an unreachable release on `orphan-line` tagged v1.0.9, exactly
// like the issue-#248 orphan fixture. Returns { dir, changelog, orphanSha }.
function makeSkewRepo(dir) {
    gitFixture(dir, ["-c", "init.defaultBranch=main", "init", "-q"]);
    gitFixture(dir, ["config", "user.email", "test@example.com"]);
    gitFixture(dir, ["config", "user.name", "Test"]);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0" }, null, 2) + "\n");
    gitFixture(dir, ["add", "package.json"]);
    gitFixture(dir, ["commit", "-q", "-m", "initial"]);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.1" }, null, 2) + "\n");
    gitFixture(dir, ["add", "package.json"]);
    gitFixture(dir, ["commit", "-q", "-m", "chore(release): v1.0.1 [skip ci]"]);
    gitFixture(dir, ["tag", "v1.0.1"]);
    // Unreachable release: created on a side branch, tagged, then HEAD returns to main.
    gitFixture(dir, ["checkout", "-q", "-b", "orphan-line"]);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.9" }, null, 2) + "\n");
    gitFixture(dir, ["add", "package.json"]);
    gitFixture(dir, ["commit", "-q", "-m", "chore(release): v1.0.9 [skip ci]"]);
    gitFixture(dir, ["tag", "v1.0.9"]);
    const orphanSha = gitFixture(dir, ["rev-parse", "v1.0.9"]).trim();
    gitFixture(dir, ["checkout", "-q", "main"]);
    const changelog = join(dir, "CHANGELOG.md");
    writeFileSync(changelog, ["# Changelog", "", "## [1.0.1] - 2026-12-05", "", "- x", ""].join("\n"), "utf8");
    return { changelog, orphanSha };
}

// Attaches a local bare "origin" and pushes `main` (always) plus the extra tags
// named in `pushTags`. Because v1.0.9 lives on orphan-line, it is only present on
// the remote when explicitly pushed.
function attachRemote(dir, remoteDir, pushTags) {
    gitFixture(dir, ["init", "--bare", "-q", remoteDir]);
    gitFixture(dir, ["remote", "add", "origin", remoteDir]);
    gitFixture(dir, ["push", "-q", "origin", "main"]);
    for (const t of pushTags) gitFixture(dir, ["push", "-q", "origin", t]);
}

// ── pure core: findOrphanTags ────────────────────────────────────────────────
test("findOrphanTags exempts a tag published on the remote (checkout skew)", async () => {
    const { findOrphanTags } = await import("../../scripts/check-release-integrity.mjs");
    const orphan = "cafebabedeadbeefcafebabe0000000000000000";
    const reachable = new Set(["deadbeef00000000000000000000000000000000"]);
    const published = new Set([orphan]);
    assert.deepEqual(
        findOrphanTags({ "1.0.9": orphan, "1.0.2": "deadbeef00000000000000000000000000000000" }, reachable, published),
        [],
        "unreachable-but-published tag is checkout skew, not an orphan finding",
    );
});

test("findOrphanTags still reports a tag unreachable from HEAD and absent from the remote", async () => {
    const { findOrphanTags } = await import("../../scripts/check-release-integrity.mjs");
    const orphan = "cafebabedeadbeefcafebabe0000000000000000";
    const reachable = new Set(["deadbeef00000000000000000000000000000000"]);
    // Empty published set (no remote / offline) reproduces the strict behaviour.
    assert.deepEqual(
        findOrphanTags({ "1.0.9": orphan }, reachable, new Set()),
        [{ kind: "orphan", version: "1.0.9", sha: orphan }],
    );
    // A remote that publishes a DIFFERENT commit does not excuse this one.
    assert.deepEqual(
        findOrphanTags({ "1.0.9": orphan }, reachable, new Set(["1111111111111111111111111111111111111111"])),
        [{ kind: "orphan", version: "1.0.9", sha: orphan }],
        "only the exact published commit is exempted",
    );
});

// ── pure core: checkReleaseIntegrity ─────────────────────────────────────────
test("checkReleaseIntegrity suppresses the orphan finding via remotePublishedTagShas", async () => {
    const { checkReleaseIntegrity } = await import("../../scripts/check-release-integrity.mjs");
    const orphan = "8888888888888888888888888888888888888888";
    const common = {
        changelogText: "# Changelog\n\n## [1.0.1] - 2026-12-05\n\n- x\n",
        records: [{ sha: "1111111111111111111111111111111111111111", subject: "chore(release): v1.0.1 [skip ci]", body: "" }],
        tagVersions: ["1.0.1", "1.0.9"],
        tagShas: {
            "1.0.1": "1111111111111111111111111111111111111111",
            "1.0.9": orphan,
        },
        headShas: ["1111111111111111111111111111111111111111"],
    };
    const strict = checkReleaseIntegrity({ ...common });
    assert.deepEqual(strict.findings, [{ kind: "orphan", version: "1.0.9", sha: orphan }]);
    const exempted = checkReleaseIntegrity({ ...common, remotePublishedTagShas: [orphan] });
    assert.deepEqual(exempted.findings, [], "remote-published orphan is not drift");
});

// ── CLI: real git remote as the secondary authority ──────────────────────────
test("CLI passes when the orphan release tag is published on the remote", { skip: REPO_ONLY_SKIP }, () => {
    const base = mkdtempSync(join(tmpdir(), "rel-skew-"));
    const dir = join(base, "repo");
    const remoteDir = join(base, "origin.git");
    try {
        mkdirSync(dir);
        const { changelog } = makeSkewRepo(dir);
        // v1.0.9 is on the remote: the bot published it ahead of this base commit.
        attachRemote(dir, remoteDir, ["v1.0.1", "v1.0.9"]);
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", changelog], { encoding: "utf8" });
        assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
        assert.ok(!/huérfano/.test(run.stderr), `no orphan expected:\n${run.stderr}`);
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

test("CLI fails when the orphan release tag is NOT on the remote", { skip: REPO_ONLY_SKIP }, () => {
    const base = mkdtempSync(join(tmpdir(), "rel-skew-"));
    const dir = join(base, "repo");
    const remoteDir = join(base, "origin.git");
    try {
        mkdirSync(dir);
        const { changelog } = makeSkewRepo(dir);
        // Only main + its tag exist remotely; v1.0.9 is a stale local-only tag.
        attachRemote(dir, remoteDir, ["v1.0.1"]);
        const run = spawnSync(process.execPath, [SCRIPT, "--repo-root", dir, "--changelog", changelog], { encoding: "utf8" });
        assert.equal(run.status, 1, `${run.stdout}\n${run.stderr}`);
        assert.match(run.stderr, /huérfano/);
        assert.match(run.stderr, /v1\.0\.9/);
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

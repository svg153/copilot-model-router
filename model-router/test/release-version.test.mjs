// Tests for scripts/release-version.mjs. Mirrors build-data.test.mjs: an
// installed copy (install.ps1) has model-router/test/ but no scripts/, so the
// sentinel below skips these tests there and the import stays lazy so the
// module still loads.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "release-version.mjs");

const REPO_ONLY_SKIP = existsSync(SCRIPT)
    ? false
    : "installed copy: scripts/release-version.mjs is not present (repo-only test)";

test("nextVersion bumps only the patch component", { skip: REPO_ONLY_SKIP }, async () => {
    const { nextVersion } = await import("../../scripts/release-version.mjs");
    assert.equal(nextVersion("1.0.0"), "1.0.1");
    assert.equal(nextVersion("0.9.12"), "0.9.13");
    assert.equal(nextVersion(" 2.3.4 "), "2.3.5");
});

test("nextVersion rejects anything that is not a bare x.y.z", { skip: REPO_ONLY_SKIP }, async () => {
    const { nextVersion } = await import("../../scripts/release-version.mjs");
    for (const bad of ["1.0", "v1.0.0", "1.0.0-rc.1", "", "latest", undefined, null]) {
        assert.throws(() => nextVersion(bad), /not a release version/);
    }
});

test("CLI prints the next version and exits 0", { skip: REPO_ONLY_SKIP }, () => {
    const res = spawnSync(process.execPath, [SCRIPT, "1.2.3"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "1.2.4");
});

test("CLI rejects an invalid version with exit 1", { skip: REPO_ONLY_SKIP }, () => {
    const res = spawnSync(process.execPath, [SCRIPT, "nope"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /not a release version/);
});

// Issue #934: semantic bumps.

test("nextVersion bumps major/minor components and resets the lower ones", { skip: REPO_ONLY_SKIP }, async () => {
    const { nextVersion } = await import("../../scripts/release-version.mjs");
    assert.equal(nextVersion("1.0.194", "minor"), "1.1.0");
    assert.equal(nextVersion("1.0.194", "major"), "2.0.0");
    assert.equal(nextVersion("0.9.12", "major"), "1.0.0");
    assert.equal(nextVersion("2.3.4", "patch"), "2.3.5");
});

test("nextVersion rejects unknown bump kinds", { skip: REPO_ONLY_SKIP }, async () => {
    const { nextVersion } = await import("../../scripts/release-version.mjs");
    for (const bad of ["minor-ish", "", "MAJOR", null, 1]) {
        assert.throws(() => nextVersion("1.0.0", bad), /not a bump kind/);
    }
});

test("classifyBump picks the highest kind implied by the messages", { skip: REPO_ONLY_SKIP }, async () => {
    const { classifyBump } = await import("../../scripts/release-version.mjs");
    assert.equal(classifyBump(["feat: add X (#12)"]), "minor");
    assert.equal(classifyBump(["feat(router): add X (#12)", "fix: y (#13)"]), "minor");
    assert.equal(classifyBump(["fix: y (#13)", "chore: z (#14)", "docs: w (#15)"]), "patch");
    assert.equal(classifyBump([]), "patch");
    assert.equal(classifyBump(undefined), "patch");
    // Breaking signals win over feature subjects.
    assert.equal(classifyBump(["feat: x (#12)", "fix: y", "", "BREAKING CHANGE: removed the old API"]), "major");
    assert.equal(classifyBump(["feat!: drop old API (#12)"]), "major");
    assert.equal(classifyBump(["refactor!: restructure storage (#15)"]), "major");
    // Only the subject counts for feat:; a body mention must not bump minor.
    assert.equal(classifyBump(["chore: bump deps (#20)\n\nmentions feat: in the body"]), "patch");
});

test("CLI honors --bump for explicit kinds", { skip: REPO_ONLY_SKIP }, () => {
    const minor = spawnSync(process.execPath, [SCRIPT, "1.0.194", "--bump", "minor"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(minor.status, 0, minor.stderr);
    assert.equal(minor.stdout.trim(), "1.1.0");
    const major = spawnSync(process.execPath, [SCRIPT, "1.0.194", "--bump", "major"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(major.status, 0, major.stderr);
    assert.equal(major.stdout.trim(), "2.0.0");
    const bad = spawnSync(process.execPath, [SCRIPT, "1.0.0", "--bump", "nope"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not a bump kind/);
});

test("CLI --commits-from falls back to patch when the tag is unreadable", { skip: REPO_ONLY_SKIP }, () => {
    const res = spawnSync(
        process.execPath,
        [SCRIPT, "1.0.194", "--commits-from", "v0.0.0-does-not-exist"],
        { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /falling back to patch/);
    assert.equal(res.stdout.trim(), "1.0.195");
});

test("CLI --commits-from on a real range exits 0 with a valid version", { skip: REPO_ONLY_SKIP }, () => {
    const tags = spawnSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
    });
    if (tags.status !== 0 || tags.stdout.trim() === "") {
        return; // shallow clone without tags: nothing to assert
    }
    const lastTag = tags.stdout.trim().split("\n")[0];
    const res = spawnSync(
        process.execPath,
        [SCRIPT, "1.0.194", "--commits-from", lastTag],
        { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

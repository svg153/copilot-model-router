// Domain: CLI integration tests — spawn-based tests that exercise the full
// check-release-integrity.mjs script with fixture repositories.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { REPO_ONLY_SKIP, REPO_ROOT, SCRIPT, makeReleaseRepo, gitFixture } from "./helpers.mjs";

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

// --- Issue #263: scoped mode — the always() post-push gate distinguishes the
// current bump's drift from pre-existing or foreign drift ---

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
    const { formatWarningAnnotation, findingKind } = await import("../../../scripts/check-release-integrity.mjs");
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

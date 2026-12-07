// Unit + fixture tests for scripts/cleanup-task-branches.mjs (issue #518).
//
// Two layers:
//   1. Pure-function tests for parseArgs / parsers / planCleanup (no git).
//   2. Fixture-repo tests that build a temporary git repo (bare "origin" +
//      clone + task branches + worktrees) and run main() against it. The
//      script is NEVER run with --apply over the real repository here.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    parseArgs,
    parseWorktreePorcelain,
    parseBranchListing,
    parseMergedBranches,
    isSquashMerged,
    planCleanup,
    main,
} from "../../scripts/cleanup-task-branches.mjs";

// ── parseArgs ────────────────────────────────────────────────────────────────

test("parseArgs: dry-run es el default; --apply/--force/--help explícitos", () => {
    const dry = parseArgs([]);
    assert.equal(dry.apply, false);
    assert.equal(dry.force, false);

    const applied = parseArgs(["--apply"]);
    assert.equal(applied.apply, true);

    const explicitDry = parseArgs(["--apply", "--dry-run"]);
    assert.equal(explicitDry.apply, false);

    const forced = parseArgs(["--apply", "--force"]);
    assert.equal(forced.force, true);

    assert.equal(parseArgs(["--help"]).help, true);
    assert.equal(parseArgs(["-h"]).help, true);
});

test("parseArgs: argumento desconocido lanza error", () => {
    assert.throws(() => parseArgs(["--nope"]), /Unrecognized argument/);
});

// ── Parsers ──────────────────────────────────────────────────────────────────

test("parseWorktreePorcelain: extrae path/branch y flags", () => {
    const text = [
        "worktree C:/repo",
        "HEAD abc123",
        "branch refs/heads/main",
        "",
        "worktree C:/elsewhere/wt-1",
        "HEAD def456",
        "branch refs/heads/task/issue-1",
        "",
        "worktree /detached/wt",
        "HEAD 789abc",
        "detached",
        "",
        "worktree /bare/repo",
        "bare",
    ].join("\n");
    const entries = parseWorktreePorcelain(text);
    assert.equal(entries.length, 4);
    assert.deepEqual(entries[0], {
        path: "C:/repo",
        head: "abc123",
        branch: "main",
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
    });
    assert.equal(entries[1].branch, "task/issue-1");
    assert.equal(entries[2].detached, true);
    assert.equal(entries[2].branch, null);
    assert.equal(entries[3].bare, true);
});

test("parseBranchListing: separa locales y remotas de origin", () => {
    const text = [
        "  main",
        "* task/current",
        "  task/old",
        "  remotes/origin/main",
        "  remotes/origin/task/old",
        "  remotes/upstream/task/fork-only",
    ].join("\n");
    const { local, remotes } = parseBranchListing(text);
    assert.deepEqual(local, ["main", "task/current", "task/old"]);
    assert.deepEqual(remotes, ["main", "task/old"]);
});

test("parseMergedBranches: ignora el marcador de rama actual", () => {
    assert.deepEqual(parseMergedBranches("  main\n* task/merged\n"), ["main", "task/merged"]);
});

// ── planCleanup (lógica de selección, sin git) ───────────────────────────────

function planBase(overrides = {}) {
    return planCleanup({
        worktrees: [],
        repoRoot: "C:/repo",
        currentWorktreePath: "C:/repo",
        currentBranch: "main",
        localBranches: [],
        mergedLocal: [],
        remoteBranches: [],
        mergedRemote: [],
        ...overrides,
    });
}

test("planCleanup: solo task/* merged se marcan como obsoletas", () => {
    const plan = planBase({
        localBranches: ["main", "task/old", "task/new", "feature/x"],
        mergedLocal: ["main", "task/old"],
    });
    assert.deepEqual(plan.localDeletions, [{ name: "task/old" }]);
    assert.ok(plan.skipped.some((s) => s.name === "task/new"));
    assert.ok(!plan.localDeletions.some((b) => b.name === "feature/x"));
});

test("planCleanup: la rama del worktree actual nunca se borra", () => {
    const plan = planBase({
        localBranches: ["main", "task/mine"],
        mergedLocal: ["main", "task/mine"],
        currentBranch: "task/mine",
    });
    assert.deepEqual(plan.localDeletions, []);
    assert.ok(plan.skipped.some((s) => s.name === "task/mine" && s.reason === "current worktree branch"));
});

test("planCleanup: worktree actual y main worktree nunca se eliminan", () => {
    const plan = planBase({
        worktrees: [
            { path: "C:/repo", branch: "task/mine" },
            { path: "C:/linked/wt", branch: "task/mine" },
            { path: "C:/linked/other", branch: "task/old" },
        ],
        repoRoot: "C:/repo",
        currentWorktreePath: "C:/linked/wt",
        currentBranch: "task/mine",
        mergedLocal: ["main", "task/mine", "task/old"],
    });
    assert.deepEqual(plan.worktreeRemovals, [{ path: "C:/linked/other", branch: "task/old" }]);
    const reasons = plan.skipped.map((s) => s.reason);
    assert.ok(reasons.includes("main worktree of this repository"));
    assert.ok(reasons.includes("current worktree"));
});

test("planCleanup: worktree con rama no-merged se conserva", () => {
    const plan = planBase({
        worktrees: [
            { path: "C:/repo", branch: "main" },
            { path: "C:/linked/wt", branch: "task/new" },
        ],
        repoRoot: "C:/repo",
        mergedLocal: ["main"],
    });
    assert.deepEqual(plan.worktreeRemovals, []);
    assert.ok(plan.skipped.some((s) => s.kind === "worktree" && s.name === "task/new"));
});

test("planCleanup: ramas remotas task/* merged se marcan; las no-merged no", () => {
    const plan = planBase({
        remoteBranches: ["main", "task/old", "task/new"],
        mergedRemote: ["main", "task/old"],
    });
    assert.deepEqual(plan.remoteDeletions, [{ name: "task/old" }]);
    assert.ok(plan.skipped.some((s) => s.kind === "remote-branch" && s.name === "task/new"));
});

test("planCleanup: rama actual protegida también en remoto", () => {
    const plan = planBase({
        remoteBranches: ["task/mine"],
        mergedRemote: ["task/mine"],
        currentBranch: "task/mine",
    });
    assert.deepEqual(plan.remoteDeletions, []);
});

// ── Detección squash-aware (issue #536, lógica pura) ─────────────────────────

test("planCleanup: rama squash-merkeada (squashMergedLocal) se marca obsoleta", () => {
    const plan = planBase({
        localBranches: ["main", "task/squashed", "task/open"],
        mergedLocal: ["main"],
        squashMergedLocal: ["task/squashed"],
    });
    assert.deepEqual(plan.localDeletions, [{ name: "task/squashed" }]);
    assert.ok(plan.skipped.some((s) => s.name === "task/open"));
});

test("planCleanup: rama remota squash-merkeada (squashMergedRemote) se marca obsoleta", () => {
    const plan = planBase({
        remoteBranches: ["main", "task/squashed", "task/open"],
        mergedRemote: [],
        squashMergedRemote: ["task/squashed"],
    });
    assert.deepEqual(plan.remoteDeletions, [{ name: "task/squashed" }]);
    assert.ok(plan.skipped.some((s) => s.kind === "remote-branch" && s.name === "task/open"));
});

test("planCleanup: worktree en rama squash-merkeada se elimina", () => {
    const plan = planBase({
        worktrees: [
            { path: "C:/repo", branch: "main" },
            { path: "C:/linked/wt", branch: "task/squashed" },
        ],
        repoRoot: "C:/repo",
        squashMergedLocal: ["task/squashed"],
    });
    assert.deepEqual(plan.worktreeRemovals, [{ path: "C:/linked/wt", branch: "task/squashed" }]);
});

// ── Fixture repo real (git init/clone/worktree) ──────────────────────────────

function git(args, cwd) {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/**
 * Builds a temporary fixture repository:
 *   - bare "origin" repo with main
 *   - clone at work/ on main
 *   - task/merged: committed, merged into main, pushed (obsolete)
 *   - task/unmerged: committed, pushed, NOT merged (kept)
 *   - task/current: merged into main, checked out in its own linked worktree
 *     (kept: current worktree)
 *   - worktree wt-merged on task/merged (obsolete)
 * Returns { base, origin, work, paths } with cleanup handled by the caller.
 */
function createFixture() {
    const base = mkdtempSync(join(tmpdir(), "cleanup-task-branches-"));
    const origin = join(base, "origin.git");
    const work = join(base, "work");
    const wtMerged = join(base, "wt-merged");
    const wtCurrent = join(base, "wt-current");

    git(["init", "--bare", "-b", "main", origin], base);
    git(["clone", origin, work], base);
    git(["config", "user.email", "test@example.com"], work);
    git(["config", "user.name", "Test"], work);

    const write = (name, content) => writeFileSync(join(work, name), content);

    write("README.md", "init\n");
    git(["add", "."], work);
    git(["commit", "-m", "init"], work);
    git(["push", "-u", "origin", "main"], work);

    // task/merged → merged into main and pushed.
    git(["checkout", "-b", "task/merged"], work);
    write("merged.txt", "merged\n");
    git(["add", "."], work);
    git(["commit", "-m", "merged work"], work);
    git(["push", "-u", "origin", "task/merged"], work);
    git(["checkout", "main"], work);
    git(["merge", "task/merged"], work);
    git(["push", "origin", "main"], work);

    // task/unmerged → pushed but never merged.
    git(["checkout", "-b", "task/unmerged"], work);
    write("unmerged.txt", "unmerged\n");
    git(["add", "."], work);
    git(["commit", "-m", "unmerged work"], work);
    git(["push", "-u", "origin", "task/unmerged"], work);
    git(["checkout", "main"], work);

    // task/current → merged into main, but checked out in its own worktree;
    // the script runs from there in one of the tests.
    git(["checkout", "-b", "task/current"], work);
    write("current.txt", "current\n");
    git(["add", "."], work);
    git(["commit", "-m", "current work"], work);
    git(["push", "-u", "origin", "task/current"], work);
    git(["checkout", "main"], work);
    git(["merge", "task/current"], work);
    git(["push", "origin", "main"], work);

    // Worktrees.
    git(["worktree", "add", wtMerged, "task/merged"], work);
    git(["worktree", "add", wtCurrent, "task/current"], work);

    return { base, origin, work, wtMerged, wtCurrent };
}

function branchExists(name, cwd) {
    try {
        return git(["branch", "--list", name], cwd).length > 0;
    } catch {
        return false;
    }
}

function remoteBranchExists(name, cwd) {
    try {
        return git(["ls-remote", "--heads", "origin", name], cwd).length > 0;
    } catch {
        return false;
    }
}

// git's `worktree list` output formats paths its own way; on Windows CI
// runners the slash direction and drive-letter casing have been observed to
// differ from the fixture paths. Normalize both sides before comparing:
// resolved real path (expands 8.3 short names), forward slashes, lowercase.
const toSlashes = (p) => String(p).replaceAll("\\", "/");

function normPath(p) {
    let s = String(p);
    try {
        s = realpathSync.native(s);
    } catch {
        // keep the raw string when the path cannot be resolved
    }
    return toSlashes(s).toLowerCase();
}

function worktreePaths(cwd) {
    return git(["worktree", "list", "--porcelain"], cwd)
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .map((line) => normPath(line.slice("worktree ".length).trim()));
}

const quietLog = () => {};

test("fixture dry-run: no borra nada y sale 0", async () => {
    const fx = createFixture();
    try {
        const code = await main({ argv: [], cwd: fx.work, log: quietLog });
        assert.equal(code, 0);
        // Nothing removed.
        assert.ok(branchExists("task/merged", fx.work));
        assert.ok(branchExists("task/unmerged", fx.work));
        assert.ok(remoteBranchExists("task/merged", fx.work));
        assert.ok(worktreePaths(fx.work).includes(normPath(fx.wtMerged)));
        assert.ok(worktreePaths(fx.work).includes(normPath(fx.wtCurrent)));
        assert.ok(existsSync(fx.wtMerged));
    } finally {
        rmSync(fx.base, { recursive: true, force: true });
    }
});

test("fixture --apply: borra solo lo obsoleto (worktree, ramas local y remotas)", async () => {
    const fx = createFixture();
    try {
        const code = await main({ argv: ["--apply"], cwd: fx.work, log: quietLog });
        assert.equal(code, 0);

        // Obsolete merged branch gone locally and remotely.
        assert.equal(branchExists("task/merged", fx.work), false);
        assert.equal(remoteBranchExists("task/merged", fx.work), false);
        // Its worktree gone.
        assert.equal(worktreePaths(fx.work).includes(normPath(fx.wtMerged)), false);
        assert.equal(existsSync(fx.wtMerged), false);

        // Unmerged branch kept (local + remote + no worktree involved).
        assert.ok(branchExists("task/unmerged", fx.work));
        assert.ok(remoteBranchExists("task/unmerged", fx.work));

        // task/current is merged and NOT the branch of the worktree we run
        // from (main), so it is obsolete too: worktree removed, branch gone.
        assert.equal(branchExists("task/current", fx.work), false);
        assert.equal(remoteBranchExists("task/current", fx.work), false);
        assert.equal(worktreePaths(fx.work).includes(normPath(fx.wtCurrent)), false);
        assert.equal(existsSync(fx.wtCurrent), false);

        // main untouched.
        assert.ok(branchExists("main", fx.work));
    } finally {
        rmSync(fx.base, { recursive: true, force: true });
    }
});

test("fixture --apply desde un worktree obsoleto: no se elimina a sí mismo", async () => {
    const fx = createFixture();
    try {
        // Run the cleanup from INSIDE wt-current (on merged task/current).
        const code = await main({ argv: ["--apply"], cwd: fx.wtCurrent, log: quietLog });
        assert.equal(code, 0);
        // The worktree we run in and its branch survive.
        assert.ok(existsSync(fx.wtCurrent));
        assert.ok(branchExists("task/current", fx.wtCurrent));
        assert.ok(remoteBranchExists("task/current", fx.wtCurrent));
        // The other obsolete items are still cleaned.
        assert.equal(branchExists("task/merged", fx.work), false);
        assert.equal(existsSync(fx.wtMerged), false);
    } finally {
        rmSync(fx.base, { recursive: true, force: true });
    }
});

test("fixture: repo sin nada obsoleto sale 0 en dry-run y apply", async () => {
    const base = mkdtempSync(join(tmpdir(), "cleanup-task-empty-"));
    try {
        const origin = join(base, "origin.git");
        const work = join(base, "work");
        git(["init", "--bare", "-b", "main", origin], base);
        git(["clone", origin, work], base);
        git(["config", "user.email", "test@example.com"], work);
        git(["config", "user.name", "Test"], work);
        writeFileSync(join(work, "README.md"), "x\n");
        git(["add", "."], work);
        git(["commit", "-m", "init"], work);
        git(["push", "-u", "origin", "main"], work);

        assert.equal(await main({ argv: [], cwd: work, log: quietLog }), 0);
        assert.equal(await main({ argv: ["--apply"], cwd: work, log: quietLog }), 0);
        assert.ok(branchExists("main", work));
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

test("main: sin origin/main devuelve 1 con mensaje claro", async () => {
    const base = mkdtempSync(join(tmpdir(), "cleanup-task-noorigin-"));
    const lines = [];
    try {
        git(["init", "-b", "main", base], base);
        git(["config", "user.email", "test@example.com"], base);
        git(["config", "user.name", "Test"], base);
        writeFileSync(join(base, "README.md"), "x\n");
        git(["add", "."], base);
        git(["commit", "-m", "init"], base);
        const code = await main({ argv: [], cwd: base, log: (l) => lines.push(l) });
        assert.equal(code, 1);
        assert.ok(lines.some((l) => l.includes("origin/main not found")));
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

// ── Fixture squash-merge real (issue #536) ───────────────────────────────────

/**
 * Builds a temporary fixture repository whose PRs are squash-merged (the
 * repo's real convention):
 *   - task/squashed: committed, squash-merged into main (different commit,
 *     same content), pushed → obsolete via content containment.
 *   - task/different: committed with content NOT in main, pushed → kept
 *     (fail-safe conservative behavior).
 */
function createSquashFixture() {
    const base = mkdtempSync(join(tmpdir(), "cleanup-task-squash-"));
    const origin = join(base, "origin.git");
    const work = join(base, "work");

    git(["init", "--bare", "-b", "main", origin], base);
    git(["clone", origin, work], base);
    git(["config", "user.email", "test@example.com"], work);
    git(["config", "user.name", "Test"], work);

    const write = (name, content) => writeFileSync(join(work, name), content);

    write("README.md", "init\n");
    git(["add", "."], work);
    git(["commit", "-m", "init"], work);
    git(["push", "-u", "origin", "main"], work);

    // task/squashed → squash-merged into main and pushed.
    git(["checkout", "-b", "task/squashed"], work);
    write("squashed.txt", "squashed content\n");
    git(["add", "."], work);
    git(["commit", "-m", "squashed work"], work);
    git(["push", "-u", "origin", "task/squashed"], work);
    git(["checkout", "main"], work);
    git(["merge", "--squash", "task/squashed"], work);
    git(["commit", "-m", "squashed work (#1)"], work);
    git(["push", "origin", "main"], work);

    // task/different → own unmerged changes, pushed. Content differs from
    // anything in main, so it must NOT be detected.
    git(["checkout", "-b", "task/different"], work);
    write("different.txt", "unique content not in main\n");
    git(["add", "."], work);
    git(["commit", "-m", "different work"], work);
    git(["push", "-u", "origin", "task/different"], work);
    git(["checkout", "main"], work);

    return { base, origin, work };
}

test("fixture squash: rama squash-merkeada detectada como obsoleta (isSquashMerged)", () => {
    const fx = createSquashFixture();
    try {
        // The squash-merged branch: same content, different commit → detected.
        assert.equal(isSquashMerged("origin/main", "task/squashed", { cwd: fx.work }), true);
        // The branch with own unmerged changes → NOT detected (fail-safe).
        assert.equal(isSquashMerged("origin/main", "task/different", { cwd: fx.work }), false);
    } finally {
        rmSync(fx.base, { recursive: true, force: true });
    }
});

test("fixture squash dry-run: detecta pero no borra la rama squash-merkeada", async () => {
    const fx = createSquashFixture();
    try {
        const code = await main({ argv: [], cwd: fx.work, log: quietLog });
        assert.equal(code, 0);
        assert.ok(branchExists("task/squashed", fx.work));
        assert.ok(remoteBranchExists("task/squashed", fx.work));
        assert.ok(branchExists("task/different", fx.work));
    } finally {
        rmSync(fx.base, { recursive: true, force: true });
    }
});

test("fixture squash --apply: borra la rama squash-merkeada y conserva la con cambios propios", async () => {
    const fx = createSquashFixture();
    try {
        const code = await main({ argv: ["--apply"], cwd: fx.work, log: quietLog });
        assert.equal(code, 0);
        // Squash-merged branch removed locally and remotely.
        assert.equal(branchExists("task/squashed", fx.work), false);
        assert.equal(remoteBranchExists("task/squashed", fx.work), false);
        // Branch with own unmerged changes kept (conservative fail-safe).
        assert.ok(branchExists("task/different", fx.work));
        assert.ok(remoteBranchExists("task/different", fx.work));
        // main untouched.
        assert.ok(branchExists("main", fx.work));
    } finally {
        rmSync(fx.base, { recursive: true, force: true });
    }
});

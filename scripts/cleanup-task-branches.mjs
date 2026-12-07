#!/usr/bin/env node
// Cleanup of obsolete task/* branches and their worktrees (issue #518).
//
// Policies:
//   - Default mode is dry-run: nothing is deleted. `--apply` performs the
//     removals. `--force` is required for any forced deletion (`git branch -D`
//     / `git worktree remove --force`); without it only safe deletions are
//     attempted.
//   - A task/* branch is obsolete when its commits are already contained in
//     `origin/main`, detected two ways (issue #536):
//       1. Ancestry: `git branch --merged origin/main` locally and
//          `git merge-base --is-ancestor` for remote task branches.
//       2. Squash-aware content containment: `git cherry origin/main <branch>`
//          reports every commit whose patch is already in `origin/main` with a
//          `-` prefix. A branch whose commits are ALL marked `-` was
//          squash-merged (same content, different commit), so it counts as
//          obsolete too. Fail-safe: anything uncertain is kept.
//   - A worktree is obsolete when its branch is a task/* branch that is
//     already merged into `origin/main`.
//   - NEVER touched: the branch of the current worktree, the main worktree,
//     and anything not listed by THIS repository's `git worktree list`
//     (foreign worktrees of other repositories are out of scope by
//     construction: only this repo's porcelain output is parsed).
//
// Order of removal with `--apply`:
//   1. `git worktree remove` for obsolete worktrees.
//   2. `git branch -d` for obsolete local branches (or `-D` with `--force`).
//   3. `git push origin --delete <branch>` for the matching remote task
//      branches.
//
// Usage:
//   node scripts/cleanup-task-branches.mjs            # dry-run (default)
//   node scripts/cleanup-task-branches.mjs --apply    # deletes obsolete items
//   node scripts/cleanup-task-branches.mjs --apply --force  # forced deletions
//   node scripts/cleanup-task-branches.mjs --help
//
// Exit codes:
//   0  finished (including "nothing to do").
//   1  argument error, missing origin/main, or a removal failed.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// ── Constants ────────────────────────────────────────────────────────────────

export const TASK_BRANCH_RE = /^task\//;

// ── CLI parsing ──────────────────────────────────────────────────────────────

export function parseArgs(argv = []) {
    const opts = { apply: false, force: false, help: false };
    for (const arg of argv) {
        if (arg === "--apply") opts.apply = true;
        else if (arg === "--dry-run") opts.apply = false;
        else if (arg === "--force") opts.force = true;
        else if (arg === "--help" || arg === "-h") opts.help = true;
        else throw new Error(`Unrecognized argument: ${arg}`);
    }
    return opts;
}

export function usage() {
    return [
        "Usage: node scripts/cleanup-task-branches.mjs [options]",
        "",
        "  --dry-run        (default) list obsolete task/* branches and worktrees.",
        "  --apply          delete obsolete worktrees (git worktree remove), local",
        "                   branches (git branch -d) and remote branches",
        "                   (git push origin --delete).",
        "  --force          allow forced deletion (git branch -D / worktree",
        "                   remove --force). Without it nothing is force-deleted.",
        "  --help           this help.",
        "",
        "Obsolete = task/* branch whose commits are already in origin/main (by",
        "ancestry OR squash-merge content containment via git cherry), or",
        "worktree whose branch is such a merged task branch. The current worktree",
        "and its branch are never touched; only this repository's worktrees are",
        "considered.",
    ].join("\n");
}

// ── Git helpers ──────────────────────────────────────────────────────────────

/** Runs a git subcommand and returns trimmed stdout. Throws on failure. */
export function gitRun(args, opts = {}) {
    try {
        return execFileSync("git", args, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            ...opts,
        }).trim();
    } catch (err) {
        const stderr = err.stderr ? String(err.stderr).trim() : "";
        throw new Error(
            `git ${args.join(" ")} failed: ${err.message}${stderr ? " — " + stderr : ""}`,
        );
    }
}

/** True when `git merge-base --is-ancestor ancestor descendant` holds. */
export function isAncestor(ancestor, descendant, opts = {}) {
    try {
        gitRun(["merge-base", "--is-ancestor", ancestor, descendant], opts);
        return true;
    } catch {
        return false;
    }
}

/**
 * True when every commit of `branch` that is not in `upstream` has an
 * equivalent patch already in `upstream` (issue #536). This detects
 * squash-merges: the branch's commits differ from main's squashed commit, but
 * `git cherry` matches them by patch-id (same content → same patch-id).
 *
 * Fail-safe by construction: empty output (no unique commits) and any git
 * failure return false, leaving the ancestry check as the deciding factor.
 */
export function isSquashMerged(upstream, branch, opts = {}) {
    let out;
    try {
        out = gitRun(["cherry", upstream, branch], opts);
    } catch {
        return false;
    }
    const lines = out.split("\n").filter((l) => l.trim());
    if (lines.length === 0) return false;
    return lines.every((l) => l.trim().startsWith("-"));
}

// ── Parsers (pure, unit-testable) ────────────────────────────────────────────

/**
 * Parses `git worktree list --porcelain` output.
 * Returns [{ path, head, branch, bare, detached, locked, prunable }] where
 * `branch` is the short branch name (null when detached).
 */
export function parseWorktreePorcelain(text) {
    const entries = [];
    let current = null;
    const flush = () => {
        if (current) entries.push(current);
        current = null;
    };
    for (const rawLine of String(text).split("\n")) {
        const line = rawLine.trimEnd();
        if (!line.trim()) continue;
        const sp = line.indexOf(" ");
        const key = sp === -1 ? line : line.slice(0, sp);
        const value = sp === -1 ? "" : line.slice(sp + 1);
        if (key === "worktree") {
            flush();
            current = { path: value, head: null, branch: null, bare: false, detached: false, locked: false, prunable: false };
        } else if (!current) {
            continue;
        } else if (key === "HEAD") {
            current.head = value;
        } else if (key === "branch") {
            current.branch = value.startsWith("refs/heads/") ? value.slice("refs/heads/".length) : value;
        } else if (key === "detached") {
            current.detached = true;
            current.branch = null;
        } else if (key === "bare") {
            current.bare = true;
        } else if (key === "locked") {
            current.locked = true;
        } else if (key === "prunable") {
            current.prunable = true;
        }
    }
    flush();
    return entries;
}

/**
 * Parses `git branch -a` output into { local: [...], remotes: [...] } short
 * names. Strips the current-branch marker (`*` / `+`) and the `remotes/<r>/`
 * prefix. Names never contain newlines; branch names with spaces are kept
 * intact.
 */
export function parseBranchListing(text) {
    const local = [];
    const remotes = [];
    for (const rawLine of String(text).split("\n")) {
        const line = rawLine.replace(/^[*+]\s+/, "").trim();
        if (!line) continue;
        if (line.startsWith("remotes/")) {
            const name = line.slice("remotes/".length);
            // Only origin remote branches are in scope for deletion.
            if (name.startsWith("origin/")) remotes.push(name.slice("origin/".length));
        } else {
            local.push(line);
        }
    }
    return { local, remotes };
}

/** Parses the output of `git branch --merged origin/main`. */
export function parseMergedBranches(text) {
    const names = [];
    for (const rawLine of String(text).split("\n")) {
        const line = rawLine.replace(/^[*+]\s+/, "").trim();
        if (line) names.push(line);
    }
    return names;
}

// ── Decision logic (pure, unit-testable) ─────────────────────────────────────

/**
 * Builds the cleanup plan from raw repository state. Pure function so the
 * selection logic is testable without spawning git.
 *
 * Inputs:
 *   worktrees            parsed `git worktree list --porcelain` entries (only
 *                        entries reported by THIS repository, so foreign
 *                        worktrees are out of scope by construction)
 *   repoRoot             absolute path of this repository's main worktree
 *   currentWorktreePath  absolute path of the worktree the script runs in
 *   currentBranch        branch checked out in the current worktree (null if detached)
 *   localBranches        all local branch names
 *   mergedLocal          names already merged into origin/main (`git branch --merged`)
 *   squashMergedLocal    task branches whose content is already in origin/main
 *                        despite squash-merging (`git cherry`, issue #536)
 *   remoteBranches       origin remote branch names (without `origin/` prefix)
 *   mergedRemote         remote branches whose tip is an ancestor of origin/main
 *   squashMergedRemote   remote branches squash-contained in origin/main (issue #536)
 *
 * Returns { worktreeRemovals, localDeletions, remoteDeletions, skipped }.
 */
export function planCleanup({
    worktrees,
    repoRoot,
    currentWorktreePath = repoRoot,
    currentBranch,
    localBranches,
    mergedLocal,
    squashMergedLocal = [],
    remoteBranches,
    mergedRemote,
    squashMergedRemote = [],
}) {
    const mergedLocalSet = new Set([...mergedLocal, ...squashMergedLocal]);
    const mergedRemoteSet = new Set([...mergedRemote, ...squashMergedRemote]);

    const worktreeRemovals = [];
    const localDeletions = [];
    const remoteDeletions = [];
    const skipped = [];

    // Worktrees: obsolete when on a merged task/* branch, never the current
    // worktree, never the main worktree, never a foreign path.
    for (const wt of worktrees) {
        const name = wt.branch;
        if (!name) {
            skipped.push({ kind: "worktree", name: wt.path, reason: "detached or bare worktree" });
            continue;
        }
        if (!TASK_BRANCH_RE.test(name)) {
            continue;
        }
        if (resolve(wt.path) === resolve(repoRoot)) {
            skipped.push({ kind: "worktree", name, reason: "main worktree of this repository" });
            continue;
        }
        if (resolve(wt.path) === resolve(currentWorktreePath)) {
            skipped.push({ kind: "worktree", name, reason: "current worktree" });
            continue;
        }
        if (!mergedLocalSet.has(name)) {
            skipped.push({ kind: "worktree", name, reason: "branch not merged into origin/main" });
            continue;
        }
        worktreeRemovals.push({ path: wt.path, branch: name });
    }

    // Local task/* branches: obsolete when merged into origin/main and not the
    // branch of the worktree we are running in.
    for (const name of localBranches) {
        if (!TASK_BRANCH_RE.test(name)) continue;
        if (name === currentBranch) {
            skipped.push({ kind: "local-branch", name, reason: "current worktree branch" });
            continue;
        }
        if (!mergedLocalSet.has(name)) {
            skipped.push({ kind: "local-branch", name, reason: "not merged into origin/main" });
            continue;
        }
        localDeletions.push({ name });
    }

    // Remote origin/task/* branches: obsolete when the tip is an ancestor of
    // origin/main. Skip ones whose local counterpart is the current branch
    // (deleting the remote would be surprising while it is checked out).
    for (const name of remoteBranches) {
        if (!TASK_BRANCH_RE.test(name)) continue;
        if (name === currentBranch) {
            skipped.push({ kind: "remote-branch", name, reason: "current worktree branch" });
            continue;
        }
        if (!mergedRemoteSet.has(name)) {
            skipped.push({ kind: "remote-branch", name, reason: "not merged into origin/main" });
            continue;
        }
        remoteDeletions.push({ name });
    }

    return { worktreeRemovals, localDeletions, remoteDeletions, skipped };
}

// ── Deletion ─────────────────────────────────────────────────────────────────

export function removeWorktree(path, { force, gitOpts } = {}) {
    const args = ["worktree", "remove"];
    if (force) args.push("--force");
    args.push(path);
    gitRun(args, gitOpts);
}

export function deleteLocalBranch(name, { force, gitOpts } = {}) {
    gitRun(["branch", force ? "-D" : "-d", name], gitOpts);
}

export function deleteRemoteBranch(name, { gitOpts } = {}) {
    gitRun(["push", "origin", "--delete", name], gitOpts);
}

// ── Reporting ────────────────────────────────────────────────────────────────

export function formatReport(plan, { apply, force, log }) {
    log("");
    log("================================================");
    log(`  task/* cleanup — ${apply ? (force ? "APPLY (--force)" : "APPLY") : "dry-run"} mode`);
    log("================================================");
    log("");

    const total =
        plan.worktreeRemovals.length + plan.localDeletions.length + plan.remoteDeletions.length;
    log(`Obsolete items: ${total}`);
    if (total === 0) {
        log("  (nothing to do)");
    }
    for (const w of plan.worktreeRemovals) {
        log(`  - worktree ${w.path} (branch ${w.branch})`);
    }
    for (const b of plan.localDeletions) {
        log(`  - local branch ${b.name}${force ? " (git branch -D)" : " (git branch -d)"}`);
    }
    for (const r of plan.remoteDeletions) {
        log(`  - remote branch origin/${r.name} (git push origin --delete)`);
    }
    if (plan.skipped.length > 0) {
        log("");
        log(`Skipped (${plan.skipped.length}):`);
        for (const s of plan.skipped) {
            log(`  - ${s.kind} ${s.name ?? ""} (${s.reason})`);
        }
    }
    log("");
    if (!apply) {
        log("This is a dry-run: nothing was deleted.");
        log("To execute: node scripts/cleanup-task-branches.mjs --apply");
    }
    log("");
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function main({ argv = [], cwd = process.cwd(), log = (line) => console.log(line) } = {}) {
    let opts;
    try {
        opts = parseArgs(argv);
    } catch (err) {
        log(String(err?.message ?? err));
        log(usage());
        return 1;
    }
    if (opts.help) {
        log(usage());
        return 0;
    }

    const gitOpts = { cwd };

    // origin/main must exist to evaluate obsolescence.
    try {
        gitRun(["rev-parse", "--verify", "--quiet", "origin/main"], gitOpts);
    } catch (err) {
        log(`error: ${err.message}`);
        log("error: origin/main not found; fetch the repository first.");
        return 1;
    }

    // The worktree the script runs in is never removed, even when it sits on
    // a merged task branch. `git rev-parse --show-toplevel` returns the
    // top-level of the CURRENT worktree (which may itself be a linked one).
    const currentWorktreePath = gitRun(["rev-parse", "--show-toplevel"], gitOpts);
    const currentBranchRaw = gitRun(["rev-parse", "--abbrev-ref", "HEAD"], gitOpts);
    const currentBranch = currentBranchRaw === "HEAD" ? null : currentBranchRaw;

    const worktrees = parseWorktreePorcelain(gitRun(["worktree", "list", "--porcelain"], gitOpts));
    const { local: localBranches, remotes: remoteBranches } = parseBranchListing(
        gitRun(["branch", "-a"], gitOpts),
    );
    const mergedLocal = parseMergedBranches(gitRun(["branch", "--merged", "origin/main"], gitOpts));
    const mergedRemote = remoteBranches.filter((name) =>
        isAncestor(`refs/remotes/origin/${name}`, "origin/main", gitOpts),
    );

    // Squash-aware detection (issue #536): repo squash-merges PRs, so task
    // branches are rarely ancestry-merged. A branch whose `git cherry` output
    // contains no `+` lines has all its content in origin/main already.
    const squashMergedLocal = localBranches
        .filter((name) => TASK_BRANCH_RE.test(name) && !mergedLocal.includes(name))
        .filter((name) => isSquashMerged("origin/main", name, gitOpts));
    const squashMergedRemote = remoteBranches
        .filter((name) => TASK_BRANCH_RE.test(name) && !mergedRemote.includes(name))
        .filter((name) => isSquashMerged("origin/main", `refs/remotes/origin/${name}`, gitOpts));

    // The first porcelain entry is the main worktree of this repository.
    const repoRoot = worktrees[0]?.path ?? currentWorktreePath;

    const plan = planCleanup({
        worktrees,
        repoRoot,
        currentWorktreePath,
        currentBranch,
        localBranches,
        mergedLocal,
        squashMergedLocal,
        remoteBranches,
        mergedRemote,
        squashMergedRemote,
    });

    formatReport(plan, { apply: opts.apply, force: opts.force, log });

    if (!opts.apply) return 0;

    let failed = 0;
    for (const wt of plan.worktreeRemovals) {
        try {
            log(`  REMOVE worktree ${wt.path}`);
            removeWorktree(wt.path, { force: opts.force, gitOpts });
        } catch (err) {
            log(`  x failed to remove worktree ${wt.path}: ${err.message}`);
            failed++;
        }
    }
    for (const b of plan.localDeletions) {
        try {
            log(`  DELETE local branch ${b.name}`);
            deleteLocalBranch(b.name, { force: opts.force, gitOpts });
        } catch (err) {
            log(`  x failed to delete local branch ${b.name}: ${err.message}`);
            failed++;
        }
    }
    for (const r of plan.remoteDeletions) {
        try {
            log(`  DELETE remote branch origin/${r.name}`);
            deleteRemoteBranch(r.name, { gitOpts });
        } catch (err) {
            log(`  x failed to delete remote branch origin/${r.name}: ${err.message}`);
            failed++;
        }
    }

    if (failed > 0) {
        log("");
        log(`${failed} deletion(s) failed.`);
        return 1;
    }
    log("");
    log("Cleanup completed.");
    return 0;
}

const invokedDirectly =
    process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
    main({ argv: process.argv.slice(2) }).then(
        (code) => process.exit(code),
        (err) => {
            console.error(`unexpected error: ${err?.message ?? err}`);
            process.exit(1);
        },
    );
}

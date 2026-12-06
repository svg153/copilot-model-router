// Shared helpers for the release-integrity test suite (issue #447 split).

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, "..", "..", "..");
export const SCRIPT = join(REPO_ROOT, "scripts", "check-release-integrity.mjs");
export const CHANGELOG = join(REPO_ROOT, "CHANGELOG.md");

export const REPO_ONLY_SKIP = existsSync(SCRIPT)
    ? false
    : "installed copy: scripts/check-release-integrity.mjs is not present (repo-only test)";

export function repoHistoryState(sha) {
    const probe = spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: REPO_ROOT, encoding: "utf8" });
    if (probe.status === 0) return "full";
    const shallow = spawnSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: REPO_ROOT, encoding: "utf8" });
    return shallow.stdout.trim() === "true" ? "shallow" : "missing";
}

export function gitFixture(cwd, args) {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
}

export function makeReleaseRepo(dir, { versions, tagged, sections, reverted = [], reland = [], relandTagged = [] }) {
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

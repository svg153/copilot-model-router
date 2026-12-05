#!/usr/bin/env node
// Release integrity gate (issue #195).
//
// Every `chore(release): vX.Y.Z` commit that lands on main is supposed to be a
// real published release: the release workflow pushes the bump commit together
// with the tag `vX.Y.Z`, opens the GitHub release, and prepends a `## [X.Y.Z]`
// section to CHANGELOG.md. The drift that motivated this gate (v1.0.33) was a
// bump commit whose tag and CHANGELOG section were never created because
// release.yml aborted right after the push. Nothing caught it: the suite only
// checks the runtime, not the release bookkeeping.
//
// This script closes that hole. For every release-bump commit in history it
// asserts that both the tag `vX.Y.Z` and the CHANGELOG section `[X.Y.Z]` exist.
// Any mismatch (a "phantom release") is reported and makes the script exit 1, so
// CI fails loudly instead of shipping an inconsistent history.
//
// Known-drift baseline: `1.0.33` is explicitly exempted because, after the
// backfill in CHANGELOG.md, it is a documented historical anomaly that must not
// be "repaired" by faking a tag/release. The exemption is part of the gate's
// contract: an unexplained drift fails, a documented one passes. See the entry
// in KNOWN_DRIFT below for the rationale.
//
// Usage:
//   node scripts/check-release-integrity.mjs
//     [--repo-root <dir>] [--changelog <path>] [--allow-drift <v1,v2>]
//
// Exit codes: 0 = history consistent (modulo documented baseline),
// 1 = drift detected or the repository state could not be inspected.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CHANGELOG = resolve(REPO_ROOT, "CHANGELOG.md");

// Matches a release-bump commit subject: "chore(release): v1.2.3 [skip ci]".
const RELEASE_SUBJECT = /^chore\(release\):\s+v(\d+\.\d+\.\d+)/;

// Documented historical drift, exempted from the tag/CHANGELOG requirement.
// key: version, value: short human rationale (also echoed in the report).
// A fix must never fabricate a tag for an unpublished version: instead add the
// version here with an explanation and backfill CHANGELOG.md (see 1.0.33).
export const KNOWN_DRIFT = {
    "1.0.33":
        "bump commit 1bca440 landed but release.yml aborted before tagging; " +
        "the intended content (PR #115) ships under [1.0.34]. Documented in " +
        "CHANGELOG.md ## [1.0.33]. See issue #195.",
};

/** Extract unique release versions from an array of commit subjects. */
export function extractReleaseVersions(subjects) {
    const out = new Set();
    for (const line of subjects) {
        const m = String(line).match(RELEASE_SUBJECT);
        if (m) out.add(m[1]);
    }
    return [...out];
}

/** Extract the set of versions documented as `## [X.Y.Z]` headings. */
export function parseChangelogVersions(text) {
    const out = new Set();
    for (const m of String(text).matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)) out.add(m[1]);
    return out;
}

/**
 * Compare release versions against available tags and CHANGELOG sections.
 * Returns one finding per version that is missing a tag and/or a section
 * (skipping exempted versions). shape: { version, missingTag, missingChangelog }.
 */
export function findDrift(releaseVersions, tagVersions, changelogVersions, exempt = {}) {
    const tags = tagVersions instanceof Set ? tagVersions : new Set(tagVersions);
    const cl = changelogVersions instanceof Set ? changelogVersions : new Set(changelogVersions);
    const findings = [];
    for (const version of releaseVersions) {
        if (Object.prototype.hasOwnProperty.call(exempt, version)) continue;
        const missingTag = !tags.has(version);
        const missingChangelog = !cl.has(version);
        if (missingTag || missingChangelog) findings.push({ version, missingTag, missingChangelog });
    }
    return findings;
}

// ── git / file IO (only used by the CLI, not the pure helpers) ────────────────

function git(repoRoot, args) {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
}

function readReleaseSubjects(repoRoot) {
    return git(repoRoot, ["log", "--no-merges", "--pretty=%s"]).split(/\r?\n/);
}

function readTagVersions(repoRoot) {
    return new Set(
        git(repoRoot, ["tag", "--list", "v*"])
            .split(/\r?\n/)
            .map((s) => s.trim().replace(/^v/, ""))
            .filter(Boolean)
    );
}

/**
 * Run the gate against a repository, returning { findings, checked, exemptions }.
 * Throws if git or the CHANGELOG cannot be read, so the caller fails loudly.
 */
export function runIntegrity({ repoRoot = REPO_ROOT, changelogPath = DEFAULT_CHANGELOG, extraAllow = [] } = {}) {
    const changelogText = readFileSync(changelogPath, "utf8");
    const releaseVersions = extractReleaseVersions(readReleaseSubjects(repoRoot));
    const tagVersions = readTagVersions(repoRoot);
    const changelogVersions = parseChangelogVersions(changelogText);
    const exempt = { ...KNOWN_DRIFT };
    for (const v of extraAllow) if (v) exempt[v] = "(allowed via --allow-drift)";
    const findings = findDrift(releaseVersions, tagVersions, changelogVersions, exempt);
    return { findings, checked: releaseVersions.length, exempted: Object.keys(exempt) };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const isCli = process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

function parseArgs(argv) {
    const opts = { extraAllow: [] };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === "--repo-root") opts.repoRoot = resolve(argv[++i]);
        else if (key === "--changelog") opts.changelog = resolve(argv[++i]);
        else if (key === "--allow-drift") {
            opts.extraAllow.push(...String(argv[++i]).split(",").map((s) => s.trim()).filter(Boolean));
        } else {
            throw new Error(`unknown argument: ${key}`);
        }
    }
    return opts;
}

function formatFinding(f) {
    const parts = [];
    if (f.missingTag) parts.push(`falta tag v${f.version}`);
    if (f.missingChangelog) parts.push(`falta sección [${f.version}] en CHANGELOG`);
    return `  - ${f.version}: ${parts.join(" y ")}`;
}

if (isCli) {
    try {
        const opts = parseArgs(process.argv.slice(2));
        const { findings, checked, exempted } = runIntegrity({
            repoRoot: opts.repoRoot ?? REPO_ROOT,
            changelogPath: opts.changelog ?? DEFAULT_CHANGELOG,
            extraAllow: opts.extraAllow,
        });
        if (findings.length === 0) {
            const ex = exempted.length ? ` (exenciones documentadas: ${exempted.join(", ")})` : "";
            console.log(`check-release-integrity: ${checked} versiones de release coherentes (tag + CHANGELOG)${ex}`);
            process.exit(0);
        }
        console.error(`check-release-integrity: DRIFT en ${findings.length} versión(es) de release:`);
        for (const f of findings.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }))) {
            console.error(formatFinding(f));
        }
        console.error("Cada commit 'chore(release): vX.Y.Z' debe tener su tag 'vX.Y.Z' y su sección '## [X.Y.Z]'.");
        process.exit(1);
    } catch (error) {
        console.error(`check-release-integrity: ${error.message}`);
        process.exit(1);
    }
}

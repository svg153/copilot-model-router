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
// Rolled-back releases are not drift (issue #211): when a post-bump step fails,
// release.yml deletes the tag AND reverts the bump commit with `git revert`, so
// the original subject stays in main's history on purpose. The bump commit that
// the revert undid is exempted automatically — identified through the revert body
// (`This reverts commit <sha>.`), never by version number alone.
//
// Exemptions are indexed by bump commit SHA, not by version (issue #232): a
// version-keyed exemption stays alive forever, so an exempted version that is
// released again later and loses its tag for a different reason is silently
// ignored again. Binding the exemption to the documented bump commit makes the
// exemption mean "this exact commit was accounted for"; any other commit that
// bumps the same version is judged normally.
//
// Known-drift baseline: `1.0.33` is explicitly exempted because, after the
// backfill in CHANGELOG.md, it is a documented historical anomaly that must not
// be "repaired" by faking a tag/release. The exemption is part of the gate's
// contract: an unexplained drift fails, a documented one passes. See the entry
// in KNOWN_DRIFT below for the rationale.
//
// Tag-side anomalies (issue #248): the release-commit walk above only sees
// commits reachable from HEAD, so it cannot see a tag whose commit never landed
// on main — exactly how an orphan `v1.0.77` slipped through the gate in round
// 10. Every `vX.Y.Z` tag is now checked independently: its commit must be
// reachable from HEAD (otherwise it is an orphan) and the tree it points at
// must declare the tagged version in package.json (otherwise it is a wrong
// tree, e.g. a tag moved onto a later bump or a random commit).
//
// Usage:
//   node scripts/check-release-integrity.mjs
//     [--repo-root <dir>] [--changelog <path>] [--allow-drift <v1,v2>]
//
// Exit codes (issue #275): 0 = clean; 1 = drift or invalid scope value; 2 = CLI
// usage error, e.g. a flag such as --scope-to or --changelog passed with no value.
//
// Scoped mode (issue #263): `--scope-to <version>` (e.g. 1.2.3) limits the
// failure condition to drift belonging to that version — every other finding
// is reported as a warning and the run stays green (exit 0). When omitted the
// gate behaves as before (any drift fails).
//
// Exit codes: 0 = history consistent (modulo documented baseline),
// 1 = drift detected or the repository state could not be inspected.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CHANGELOG = resolve(REPO_ROOT, "CHANGELOG.md");
// Issue #272: workspace-relative path used as the file= target of GitHub Actions
// ::warning:: annotations for out-of-scope findings, so the annotation renders
// against this script in the PR check summary.
const SELF_FILE = "scripts/check-release-integrity.mjs";

// Matches a release-bump commit subject: "chore(release): v1.2.3 [skip ci]".
const RELEASE_SUBJECT = /^chore\(release\):\s+v(\d+\.\d+\.\d+)/;

// ── exemption model (issue #232) ─────────────────────────────────────────────
// An exemption entry has one of two shapes:
//   { reason, bumpShas: ["<full or abbreviated sha>", ...] }  commit-bound
//   "free text rationale"                                     version-bound
// Commit-bound is the contract: the gate only skips the drift carried by one of
// the listed bump commits (or by the commit the version tag actually points
// at). The version-bound shape exists solely for the explicit operator escape
// hatch `--allow-drift`, where the intent is to silence the gate now; it is
// echoed as such in the report so it never looks like a documented exemption.
//
// Documented historical drift, exempted from the tag/CHANGELOG requirement.
// key: version, value: rationale + the exact bump commit it describes.
// A fix must never fabricate a tag for an unpublished version: instead add the
// version here with an explanation and backfill CHANGELOG.md (see 1.0.33).
export const KNOWN_DRIFT = {
    "1.0.33": {
        reason:
            "bump commit 1bca440 landed but release.yml aborted before tagging; " +
            "the intended content (PR #115) ships under [1.0.34]. Documented in " +
            "CHANGELOG.md ## [1.0.33]. See issue #195.",
        // Issue #232: the anomaly is commit 1bca440, not the version number.
        bumpShas: ["1bca440045fa551302d02cb76a4b20ad87d37cdf"],
    },
};

// A release the workflow rolled back (issue #211) keeps its bump commit in
// history: the rollback reverts it with a NEW commit instead of rewriting main.
// The revert commit's default subject quotes the original one, so it marks the
// version as deliberately undone — requiring a tag and a CHANGELOG section for
// it would be wrong, that release must not exist. Only the exact
// `Revert "chore(release): ..."` shape produced by `git revert --no-edit` counts,
// so a revert of the revert (release re-landed) is not exempted.
const ROLLBACK_SUBJECT = /^Revert\s+"chore\(release\):\s+v(\d+\.\d+\.\d+)/;

/** Extract unique release versions from an array of commit subjects. */
export function extractReleaseVersions(subjects) {
    const out = new Set();
    for (const line of subjects) {
        const m = String(line).match(RELEASE_SUBJECT);
        if (m) out.add(m[1]);
    }
    return [...out];
}

/** Extract the versions whose bump commit was reverted (rolled-back releases). */
export function extractRolledBackVersions(subjects) {
    const out = new Set();
    for (const line of subjects) {
        const m = String(line).match(ROLLBACK_SUBJECT);
        if (m) out.add(m[1]);
    }
    return [...out];
}

/**
 * Split `git log --pretty=%H%x1f%s%x1f%b%x1e` output into commit records. A
 * record is { sha, subject, body }; the body is needed to recover the exact
 * commit a `git revert` undid (issue #232).
 */
export function parseLogRecords(raw) {
    const out = [];
    for (const chunk of String(raw).split("\x1e")) {
        const record = chunk.replace(/^\s+/, "");
        if (!record.trim()) continue;
        const [sha = "", subject = "", body = ""] = record.split("\x1f");
        if (!sha.trim()) continue;
        out.push({ sha: sha.trim(), subject: subject.trim(), body });
    }
    return out;
}

/**
 * Release bump commits as { version, sha } entries. Accepts log records or bare
 * subject strings (then the SHA is unknown, and a commit-bound exemption cannot
 * cover them — that is the point of issue #232).
 */
export function extractReleaseCommits(entries) {
    const out = [];
    const seen = new Set();
    for (const entry of entries ?? []) {
        const subject = typeof entry === "string" ? entry : String(entry?.subject ?? "");
        const m = subject.match(RELEASE_SUBJECT);
        if (!m) continue;
        const sha = typeof entry === "string" ? null : (entry.sha ?? null);
        const key = `${m[1]}\u0000${sha ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ version: m[1], sha });
    }
    return out;
}

// `git revert --no-edit` writes the exact commit it undid into the body, which is
// what lets a rollback exemption be commit-bound instead of version-bound.
const REVERTED_COMMIT = /This reverts commit ([0-9a-f]{7,40})\./i;

/**
 * Rolled-back releases as { version, bumpSha } entries, derived from the revert
 * commits. The SHA comes from the revert body; when it is absent (hand-written
 * revert message) the most recent bump commit of that version preceding the
 * revert is used. If no bump commit can be identified the rollback is NOT
 * exempted: an unverifiable exemption is exactly the failure mode issue #232
 * removes, and the gate then fails loudly instead of hiding real drift.
 */
export function extractRollbackExemptions(records) {
    const out = [];
    const list = records ?? [];
    for (let i = 0; i < list.length; i++) {
        const record = list[i];
        const m = String(record?.subject ?? record).match(ROLLBACK_SUBJECT);
        if (!m) continue;
        const version = m[1];
        const bumpSha = resolveRevertedBumpSha(list, i, version);
        if (bumpSha) out.push({ version, bumpSha });
    }
    return out;
}

function resolveRevertedBumpSha(records, index, version) {
    const declared = String(records[index].body ?? "").match(REVERTED_COMMIT)?.[1]?.toLowerCase();
    if (declared) {
        // Trust the body only when the commit it names really is a bump of the
        // same version: history may have been rewritten after the revert.
        const match = records.find((r) => r.sha && releaseSubjectVersion(r.subject) === version && shaMatches(r.sha, declared));
        if (match) return match.sha;
    }
    // Fallback: the bump commit the revert undid is the closest one of that
    // version below it in the (newest-first) log.
    for (let j = index + 1; j < records.length; j++) {
        if (releaseSubjectVersion(records[j].subject ?? "") === version) return records[j].sha;
    }
    return null;
}

function releaseSubjectVersion(subject) {
    return String(subject ?? "").match(RELEASE_SUBJECT)?.[1] ?? null;
}

/** Normalize an exemption entry to { rationale, shas } (shas null = version-bound). */
export function normalizeExemption(entry) {
    if (typeof entry === "string") return { rationale: entry, shas: null };
    const shas = entry?.bumpShas ?? entry?.shas;
    return {
        rationale: entry?.reason ?? entry?.rationale ?? "",
        shas: Array.isArray(shas) ? shas.filter(Boolean) : (shas ? [shas] : []),
    };
}

/** Case-insensitive full/abbreviated SHA comparison (min 7 chars, git's rule). */
export function shaMatches(a, b) {
    if (!a || !b) return false;
    const x = String(a).toLowerCase();
    const y = String(b).toLowerCase();
    if (x.length < 7 || y.length < 7) return false;
    return x.length >= y.length ? x.startsWith(y) : y.startsWith(x);
}

/**
 * True when the release carried by commit `sha` of `version` is exempted.
 * A commit-bound exemption only covers the documented bump commits — matched
 * against the bump commit itself or the commit the version tag points at — so a
 * later bump of the same version is judged normally again (issue #232).
 */
export function isExempted(version, sha, exempt = {}, { tagSha = null } = {}) {
    if (!Object.prototype.hasOwnProperty.call(exempt, version)) return false;
    const { shas } = normalizeExemption(exempt[version]);
    if (shas === null) return true; // explicit version-bound override (--allow-drift)
    if (!shas.length) return false;  // documented but unverifiable: never a free pass
    return shas.some((documented) => shaMatches(documented, sha) || shaMatches(documented, tagSha));
}

/** Human-readable exemption summary: `1.0.33@1bca4400` when commit-bound. */
export function describeExemptions(exempt = {}) {
    return Object.keys(exempt).map((version) => {
        const { shas } = normalizeExemption(exempt[version]);
        if (!shas) return `${version} (por versión)`;
        if (!shas.length) return `${version} (sin SHA documentado)`;
        return `${version}@${shas.map((s) => s.slice(0, 8)).join(",")}`;
    });
}

/** Extract the set of versions documented as `## [X.Y.Z]` headings. */
export function parseChangelogVersions(text) {
    const out = new Set();
    for (const m of String(text).matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)) out.add(m[1]);
    return out;
}

/**
 * Compare release commits against available tags and CHANGELOG sections.
 * `releases` accepts version strings (legacy, version-only) or
 * `{ version, sha }` entries. Returns one finding per release that is missing a
 * tag and/or a section, skipping the ones covered by an exemption:
 * shape: { version, missingTag, missingChangelog } (+ sha when the input had one).
 * `tagShas` optionally maps version -> commit the tag points at, so a documented
 * bump SHA can also be matched through the tag itself.
 */
export function findDrift(releases, tagVersions, changelogVersions, exempt = {}, tagShas = {}) {
    const tags = tagVersions instanceof Set ? tagVersions : new Set(tagVersions);
    const cl = changelogVersions instanceof Set ? changelogVersions : new Set(changelogVersions);
    const findings = [];
    for (const release of releases) {
        const version = typeof release === "string" ? release : release.version;
        const sha = typeof release === "string" ? null : (release.sha ?? null);
        if (!isExempted(version, sha, exempt, { tagSha: tagShas[version] ?? null })) {
            const missingTag = !tags.has(version);
            const missingChangelog = !cl.has(version);
            if (!missingTag && !missingChangelog) continue;
            const finding = { version, missingTag, missingChangelog };
            if (sha) finding.sha = sha;
            findings.push(finding);
        }
    }
    return findings;
}

/**
 * Orphan tags (issue #248): entries of `tagShas` (version -> commit sha) whose
 * commit is NOT reachable from HEAD. `reachableShas` is the set of commit shas
 * returned by `git rev-list HEAD`. Shape: { kind: "orphan", version, sha }.
 */
export function findOrphanTags(tagShas, reachableShas) {
    const reachable = reachableShas instanceof Set ? reachableShas : new Set(reachableShas ?? []);
    const out = [];
    for (const [version, sha] of Object.entries(tagShas ?? {})) {
        if (!reachable.has(sha)) out.push({ kind: "orphan", version, sha });
    }
    return out;
}

/**
 * Wrong-tree tags (issue #248): entries of `tagShas` whose (reachable) commit
 * tree declares a different version in package.json. `treeVersions` maps
 * commit sha -> version string; a sha missing from the map (package.json
 * unreadable at that tree) is never flagged — an unverifiable tree is not
 * evidence of drift. Shape: { kind: "wrong-tree", version, sha, treeVersion }.
 */
export function findWrongTreeTags(tagShas, treeVersions) {
    const out = [];
    for (const [version, sha] of Object.entries(tagShas ?? {})) {
        const declared = treeVersions?.[sha];
        if (declared == null || declared === version) continue;
        out.push({ kind: "wrong-tree", version, sha, treeVersion: declared });
    }
    return out;
}

/**
 * Normalize a scoped version (issue #263): accepts "1.2.3" or "v1.2.3",
 * returns the bare version or null when the value is not a plain
 * MAJOR.MINOR.PATCH (pre-release suffixes and junk never match a finding's
 * bare version, so they would silently scope the gate to nothing).
 */
export function normalizeScopeVersion(value) {
    const v = String(value ?? "").trim().replace(/^v/i, "");
    return /^\d+\.\d+\.\d+$/.test(v) ? v : null;
}

/**
 * Issue #263: partition findings into those belonging to the scoped version
 * (`scoped` — the gate must fail on them) and the rest (`warnings` — foreign
 * or pre-existing drift, report but stay green). Findings carry a bare
 * version; `scopeVersion` may be "1.2.3" or "v1.2.3".
 */
export function splitScopedFindings(findings, scopeVersion) {
    const want = normalizeScopeVersion(scopeVersion);
    const scoped = [];
    const warnings = [];
    for (const f of findings ?? []) {
        if (want !== null && String(f?.version ?? "") === want) scoped.push(f);
        else warnings.push(f);
    }
    return { scoped, warnings };
}

// ── git / file IO (only used by the CLI, not the pure helpers) ────────────────

function git(repoRoot, args) {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
}

// Records (sha + subject + body) are what makes the rollback exemption
// commit-bound: the revert body names the exact bump commit it undid.
function readReleaseRecords(repoRoot) {
    return parseLogRecords(git(repoRoot, ["log", "--no-merges", "--pretty=%H%x1f%s%x1f%b%x1e"]));
}

/**
 * Strict semver release-tag predicate: a tag name counts as a release only when
 * it is exactly `vMAJOR.MINOR.PATCH` (issue #262). The previous `startsWith("v")`
 * check let junk tags like `vfoo` or `v2-beta` through, which then polluted the
 * tag-side anomaly detection (orphan / wrong-tree) and the version-keyed drift
 * lookups. Pre-release suffixes are intentionally rejected: neither the CHANGELOG
 * parser (`## [X.Y.Z]`) nor the release-bump matcher handles them, so accepting
 * them here would only create half-supported entries.
 */
export function isReleaseTagName(name) {
    return /^v\d+\.\d+\.\d+$/.test(String(name ?? "").trim());
}

/**
 * Broad tag-scan predicate (issue #274): a tag is worth scanning for orphan /
 * wrong-tree anomalies when it starts with `v` followed by a digit. Unlike
 * `isReleaseTagName` (strict `vMAJOR.MINOR.PATCH`), this ACCEPTS pre-release and
 * build suffixes (`v1.0.99-rc1`, `v1.0.0+build`) so that any version-shaped tag
 * gets reachability / tree verification, not just the ones the CHANGELOG and
 * bump-matcher understand. Junk tags (`vfoo`, `v2-beta` is still version-shaped
 * but `vfoo`/`release-1` are not) stay out because they never begin with
 * `v`+digit. Version COMPARISON still uses `isReleaseTagName`, so half-supported
 * pre-release entries never pollute the per-version drift lookups.
 */
export function isScannableTagName(name) {
    return /^v\d+/.test(String(name ?? "").trim());
}

function readTagVersions(repoRoot) {
    return new Set(
        git(repoRoot, ["tag", "--list", "v*"])
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(isReleaseTagName)
            .map((s) => s.replace(/^v/, ""))
            .filter(Boolean)
    );
}

/** version -> commit every scannable `v*` tag points at (issue #274: the
 * orphan / wrong-tree scan covers ALL version-shaped tags, pre-release/build
 * included; annotated tags are peeled). */
function readTagCommitShas(repoRoot) {
    const out = {};
    const raw = git(repoRoot, [
        "for-each-ref",
        "--format=%(refname:short)%1f%(objecttype)%1f%(objectname)%1f%(*objectname)",
        "refs/tags",
    ]);
    for (const line of raw.split(/\r?\n/)) {
        const [name, type, oid, peeled] = line.split("\x1f").map((s) => (s ?? "").trim());
        if (!isScannableTagName(name)) continue;
        const commit = type === "tag" ? peeled : oid;
        if (commit) out[name.slice(1)] = commit;
    }
    return out;
}

/** package.json version declared by the tree of `sha`, or null when unreadable. */
function readTreeVersion(repoRoot, sha) {
    try {
        return JSON.parse(git(repoRoot, ["show", `${sha}:package.json`])).version ?? null;
    } catch {
        return null;
    }
}

/**
 * Run the gate against a repository, returning { findings, checked, exempted,
 * rollbackExemptions }. `findings` mixes release-commit drift with tag-side
 * anomalies (issue #248: orphan tags and wrong-tree tags). Throws if git or the
 * CHANGELOG cannot be read, so the caller fails loudly.
 */
export function runIntegrity({ repoRoot = REPO_ROOT, changelogPath = DEFAULT_CHANGELOG, extraAllow = [] } = {}) {
    const changelogText = readFileSync(changelogPath, "utf8");
    const records = readReleaseRecords(repoRoot);
    const releaseCommits = extractReleaseCommits(records);
    const tagVersions = readTagVersions(repoRoot);
    const tagShas = readTagCommitShas(repoRoot);
    const changelogVersions = parseChangelogVersions(changelogText);
    const exempt = structuredCloneOf(KNOWN_DRIFT);
    // Rolled-back releases (issue #211): the bump commit is still in history, but
    // the workflow deleted its tag on purpose, so it is not drift. The exemption
    // is bound to that bump commit's SHA (issue #232): a version rolled back and
    // released for real passes because its new bump commit has a tag and a section,
    // and a version rolled back once and then lost its tag on a SECOND attempt
    // fails, because the new commit is not the documented one.
    const rollbackExemptions = extractRollbackExemptions(records);
    for (const { version, bumpSha } of rollbackExemptions) {
        const entry = exempt[version] ?? (exempt[version] = {
            reason: "bump commit reverted by the release rollback (issue #211)",
            bumpShas: [],
        });
        if (!entry.bumpShas.includes(bumpSha)) entry.bumpShas.push(bumpSha);
    }
    for (const v of extraAllow) if (v) exempt[v] = "(allowed via --allow-drift)";
    const findings = findDrift(releaseCommits, tagVersions, changelogVersions, exempt, tagShas);
    // Issue #248: the tag side. Reachability comes from `git rev-list HEAD`; the
    // tree check only runs for reachable tags so an orphan is reported once, as
    // an orphan, instead of twice.
    const headShas = new Set(git(repoRoot, ["rev-list", "HEAD"]).split(/\r?\n/).filter(Boolean));
    const treeVersions = {};
    for (const sha of Object.values(tagShas)) {
        if (headShas.has(sha)) treeVersions[sha] = readTreeVersion(repoRoot, sha);
    }
    findings.push(...findOrphanTags(tagShas, headShas), ...findWrongTreeTags(tagShas, treeVersions));
    return {
        findings,
        checked: releaseCommits.length,
        exempted: Object.keys(exempt),
        exemptionSummary: describeExemptions(exempt),
        rollbackExemptions,
    };
}

function structuredCloneOf(table) {
    const out = {};
    for (const [version, entry] of Object.entries(table)) {
        out[version] = typeof entry === "string" ? entry : { ...entry, bumpShas: [...(entry.bumpShas ?? [])] };
    }
    return out;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const isCli = process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

// Issue #275: a value-taking flag passed with no value (--scope-to as the last
// argv token, or followed by another flag) must be a hard usage error exiting
// 2. Before this, `--scope-to` with no value silently degraded to "no scope"
// (the post-push gate lost its scope without anyone noticing) and `--changelog`
// threw an opaque resolve(undefined) TypeError exiting 1.
function requireValue(argv, i, key) {
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
        const err = new Error(`${key} requires a value`);
        err.usage = true;
        throw err;
    }
    return value;
}

function parseArgs(argv) {
    const opts = { extraAllow: [] };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === "--repo-root") opts.repoRoot = resolve(requireValue(argv, i++, key));
        else if (key === "--changelog") opts.changelog = resolve(requireValue(argv, i++, key));
        else if (key === "--allow-drift") {
            opts.extraAllow.push(...requireValue(argv, i++, key).split(",").map((s) => s.trim()).filter(Boolean));
        } else if (key === "--scope-to") {
            opts.scopeTo = requireValue(argv, i++, key);
        } else {
            throw new Error(`unknown argument: ${key}`);
        }
    }
    return opts;
}

function formatFinding(f) {
    if (f.kind === "orphan") {
        return `  - v${f.version}: tag huérfano → ${f.sha.slice(0, 8)} no alcanzable desde HEAD`;
    }
    if (f.kind === "wrong-tree") {
        return `  - v${f.version}: tag → ${f.sha.slice(0, 8)} (wrong tree: package.json declara v${f.treeVersion})`;
    }
    const parts = [];
    if (f.missingTag) parts.push(`falta tag v${f.version}`);
    if (f.missingChangelog) parts.push(`falta sección [${f.version}] en CHANGELOG`);
    const commit = f.sha ? ` (bump ${f.sha.slice(0, 8)})` : "";
    return `  - ${f.version}${commit}: ${parts.join(" y ")}`;
}

// Issue #272: a finding's category. Drift findings (missing tag / CHANGELOG
// section) carry no explicit `kind` field, so they normalize to "drift"; orphan
// and wrong-tree findings set it. Kept in sync with formatFinding's branches.
export function findingKind(f) {
    return f?.kind ?? "drift";
}

// Issue #272: GitHub Actions workflow command that turns an out-of-scope finding
// into a ::warning:: annotation, so it shows in the check summary/annotation
// line and not only in the raw log. The path is relative to the workspace root
// so the annotation attaches to this script. version/kind are plain tokens
// (semver + category), so no workflow-command escaping is needed.
export function formatWarningAnnotation(f) {
    return `::warning file=${SELF_FILE}::version=${f?.version ?? ""} kind=${findingKind(f)}`;
}

if (isCli) {
    try {
        const opts = parseArgs(process.argv.slice(2));
        // Issue #263: scoped mode. The always() post-push job in release.yml
        // passes the version this run actually bumped, so only drift belonging
        // to THAT version can fail the job; foreign findings (tags from other
        // branches, manual releases, pre-existing anomalies) are warnings.
        let scope = null;
        if (opts.scopeTo !== undefined) {
            scope = normalizeScopeVersion(opts.scopeTo);
            if (scope === null) {
                throw new Error(`--scope-to expects a version like 1.2.3 (got "${opts.scopeTo}")`);
            }
        }
        const { findings, checked, exempted, exemptionSummary } = runIntegrity({
            repoRoot: opts.repoRoot ?? REPO_ROOT,
            changelogPath: opts.changelog ?? DEFAULT_CHANGELOG,
            extraAllow: opts.extraAllow,
        });
        const byVersion = (a, b) => a.version.localeCompare(b.version, undefined, { numeric: true });
        if (scope !== null) {
            const { scoped, warnings } = splitScopedFindings(findings, scope);
            const sortedWarnings = warnings.sort(byVersion);
            // Issue #272: on CI (GITHUB_ACTIONS=true), render out-of-scope findings
            // as ::warning:: GitHub annotations so they surface in the check summary,
            // not only in the raw log. Locally, keep the human-readable text.
            const isCI = process.env.GITHUB_ACTIONS === "true";
            if (sortedWarnings.length) {
                if (isCI) {
                    console.log(`check-release-integrity: ${sortedWarnings.length} anomalía(s) fuera del scope (--scope-to v${scope}), anotadas como ::warning:: (issue #272):`);
                    for (const f of sortedWarnings) console.log(formatWarningAnnotation(f));
                } else {
                    console.log(`check-release-integrity: ${sortedWarnings.length} anomalía(s) fuera del scope (--scope-to v${scope}), solo aviso (issue #263):`);
                    for (const f of sortedWarnings) console.log(formatFinding(f));
                }
            }
            if (scoped.length === 0) {
                const ex = exemptionSummary.length ? ` (exenciones documentadas: ${exemptionSummary.join(", ")})` : "";
                console.log(`check-release-integrity: v${scope} coherente (tag + CHANGELOG); ${checked} versiones de release inspeccionadas, ${sortedWarnings.length} aviso(s) fuera del scope${ex}.`);
                process.exit(0);
            }
            console.error(`check-release-integrity: DRIFT del bump actual v${scope} en ${scoped.length} hallazgo(s):`);
            for (const f of scoped.sort(byVersion)) console.error(formatFinding(f));
            console.error("Cada commit 'chore(release): vX.Y.Z' debe tener su tag 'vX.Y.Z' y su sección '## [X.Y.Z]'.");
            console.error("Cada tag 'vX.Y.Z' debe apuntar a un commit alcanzable desde HEAD cuyo package.json declare X.Y.Z (issue #248).");
            if (exempted.length) {
                console.error(`Exenciones vigentes (por commit de bump): ${exemptionSummary.join(", ")}.`);
                console.error("Una exención no cubre un commit de bump distinto del documentado.");
            }
            process.exit(1);
        }
        if (findings.length === 0) {
            const ex = exemptionSummary.length ? ` (exenciones documentadas: ${exemptionSummary.join(", ")})` : "";
            console.log(`check-release-integrity: ${checked} versiones de release coherentes (tag + CHANGELOG)${ex}`);
            process.exit(0);
        }
        console.error(`check-release-integrity: DRIFT en ${findings.length} versión(es) de release:`);
        for (const f of findings.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }))) {
            console.error(formatFinding(f));
        }
        console.error("Cada commit 'chore(release): vX.Y.Z' debe tener su tag 'vX.Y.Z' y su sección '## [X.Y.Z]'.");
        console.error("Cada tag 'vX.Y.Z' debe apuntar a un commit alcanzable desde HEAD cuyo package.json declare X.Y.Z (issue #248).");
        // Issue #232: an exemption is bound to a bump commit. When the drifting
        // commit is not the documented one, the version stays in the table on
        // purpose; say so instead of letting the reader think the gate is broken.
        if (exempted.length) {
            console.error(`Exenciones vigentes (por commit de bump): ${exemptionSummary.join(", ")}.`);
            console.error("Una exención no cubre un commit de bump distinto del documentado.");
        }
        process.exit(1);
    } catch (error) {
        console.error(`check-release-integrity: ${error.message}`);
        // Issue #275: usage errors (flag without a value) exit 2; the gate's own
        // failures keep exiting 1.
        process.exit(error.usage ? 2 : 1);
    }
}

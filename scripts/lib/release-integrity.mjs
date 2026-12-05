// Core release-integrity gate logic (issue #195, split out of
// scripts/check-release-integrity.mjs by issue #295). Presentation lives in
// lib/release-formatters.mjs and the CLI entry point is
// scripts/check-release-integrity.mjs.
//
// Layering (issue #295 purity requirement, follow-up to PR #301 review):
//   - checkReleaseIntegrity(...) is PURE: it only consumes already-read data
//     (changelog text, commit records, tag maps, reachability, tree versions)
//     and returns findings. No readFileSync, no git.
//   - collectReleaseIntegrityInput(...) is the I/O adapter: it reads the
//     CHANGELOG and asks git everything the core needs.
//   - runIntegrity(...) = collect + pure core; the stable entry used by the CLI.
//
// Every `chore(release): vX.Y.Z` commit that lands on main is supposed to be a
// real published release: the release workflow pushes the bump commit together
// with the tag `vX.Y.Z`, opens the GitHub release, and prepends a `## [X.Y.Z]`
// section to CHANGELOG.md. Any mismatch (a "phantom release") is reported so CI
// fails loudly instead of shipping an inconsistent history.
//
// Rolled-back releases are not drift (issue #211): a revert commit names the
// exact bump it undid, so the exemption is commit-bound (issue #232).
//
// Tag-side anomalies (issue #248): every `vX.Y.Z` tag is checked independently:
// its commit must be reachable from HEAD (otherwise orphan) and the tree it
// points at must declare the tagged version in package.json (otherwise wrong).
// Checkout-skew exemption (PR #318 follow-up to issue #310): a tag that is
// unreachable from HEAD only because this checkout's base predates the auto-release
// bot's merge is NOT drift when the same release commit is published on the remote
// (present in `git ls-remote --tags`). Only a tag absent from both HEAD and the
// remote (a stale/hand-made local tag) is reported as an orphan.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_CHANGELOG = resolve(REPO_ROOT, "CHANGELOG.md");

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
 *
 * Checkout-skew exemption (PR #318 follow-up to issue #310): the auto-release
 * bot pushes a bump commit together with its `vX.Y.Z` tag to the remote, so a
 * branch whose base commit predates that merge sees the tag as unreachable even
 * though the release really was published. `publishedShas` is the set of commit
 * shas the remote publishes via its release tags (from `git ls-remote --tags`):
 * an unreachable tag whose commit is in that set is a checkout artifact, NOT
 * integrity drift, and is skipped. A tag that is unreachable AND absent from
 * the remote (a stale local tag or one created by hand) stays an orphan, so the
 * check still fails loudly for genuine drift.
 */
export function findOrphanTags(tagShas, reachableShas, publishedShas = []) {
    const reachable = reachableShas instanceof Set ? reachableShas : new Set(reachableShas ?? []);
    const published = publishedShas instanceof Set ? publishedShas : new Set(publishedShas ?? []);
    const out = [];
    for (const [version, sha] of Object.entries(tagShas ?? {})) {
        if (reachable.has(sha)) continue;
        if (published.has(sha)) continue; // published on the remote: checkout skew, not drift
        out.push({ kind: "orphan", version, sha });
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

// ── git / file IO (used only by collectReleaseIntegrityInput; the pure core
//    checkReleaseIntegrity never touches the filesystem or spawns git) ─────────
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
 * Commit shas the remote publishes via its `v*` release tags, used as the
 * secondary authority for the checkout-skew exemption (PR #318 follow-up to
 * issue #310). Runs `git ls-remote --tags <remote>` against the first configured
 * remote (preferring `origin`) and collects, for every version-shaped tag
 * (`isScannableTagName`), both the ref oid and the peeled `^{}` commit oid so
 * that annotated and lightweight tags are matched against the peeled commit
 * `readTagCommitShas` returns.
 *
 * Best-effort by design: when no remote is configured (throwaway test fixtures)
 * or the network/remote is unreachable, this returns an empty set and the gate
 * falls back to the strict HEAD-reachability behaviour. An empty set can only
 * ever ADD orphan findings, never hide them, so a degraded read is fail-safe:
 * it cannot turn real drift green.
 */
function readRemoteTagShas(repoRoot) {
    const oids = new Set();
    let raw;
    try {
        const remotes = git(repoRoot, ["remote"]).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const target = remotes.includes("origin") ? "origin" : remotes[0];
        if (!target) return oids;
        raw = git(repoRoot, ["ls-remote", "--tags", target]);
    } catch {
        return oids;
    }
    for (const line of String(raw).split(/\r?\n/)) {
        const [oid, ref] = line.split("\t");
        if (!oid || !ref) continue;
        // refs/tags/vX.Y.Z and its peeled form refs/tags/vX.Y.Z^{}
        const name = ref.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, "");
        if (isScannableTagName(name)) oids.add(oid.trim());
    }
    return oids;
}

/**
 * Pure core of the gate (issue #295): consumes already-read repository data and
 * returns the integrity report. NO filesystem and NO git access here — every
 * input arrives as a parameter, so the logic is deterministic and directly
 * testable with synthetic fixtures.
 *
 * Inputs:
 *   changelogText   raw CHANGELOG.md content (versions parsed from it).
 *   records         git log commit records ({ sha, subject, body }); release
 *                   commits and rollback exemptions are derived from them.
 *   releaseCommits  optional pre-derived { version, sha } list (else derived
 *                   from `records`).
 *   tagVersions     iterable/Set of bare versions covered by `vX.Y.Z` tags.
 *   tagShas         version -> commit the `vX.Y.Z` tag points at (peeled).
 *   headShas        iterable/Set of commit shas reachable from HEAD.
 *   treeVersions    commit sha -> package.json version declared by that tree
 *                   (null/absent = unreadable tree, never flagged).
 *   remotePublishedTagShas
 *                   iterable/Set of commit shas the remote publishes via its
 *                   release tags (PR #318 follow-up). An unreachable tag whose
 *                   commit is in this set is checkout skew, not orphan drift.
 *                   Defaults to empty (strict HEAD-only reachability).
 *   extraAllow      version-bound escape hatch from `--allow-drift`.
 *   knownDrift      documented-drift exemption table (defaults to KNOWN_DRIFT).
 *
 * Returns { findings, checked, exempted, exemptionSummary, rollbackExemptions }.
 * `findings` mixes release-commit drift with tag-side anomalies (issue #248:
 * orphan tags and wrong-tree tags). The wrong-tree check only runs for
 * reachable tags so an orphan is reported once, as an orphan, not twice.
 */
export function checkReleaseIntegrity({
    changelogText = "",
    records = [],
    releaseCommits = null,
    tagVersions = [],
    tagShas = {},
    headShas = [],
    treeVersions = {},
    remotePublishedTagShas = [],
    extraAllow = [],
    knownDrift = KNOWN_DRIFT,
} = {}) {
    const commits = releaseCommits ?? extractReleaseCommits(records);
    const changelogVersions = parseChangelogVersions(changelogText);
    const exempt = cloneExemptionTable(knownDrift);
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
    const findings = findDrift(commits, tagVersions, changelogVersions, exempt, tagShas);
    // Issue #248: the tag side. Reachability gates the tree check so an orphan
    // is reported once, as an orphan, instead of twice. `remotePublishedTagShas`
    // exempts checkout-skew tags (published on the remote but unreachable from
    // this HEAD) from the orphan finding — see findOrphanTags.
    const reachable = headShas instanceof Set ? headShas : new Set(headShas ?? []);
    const reachableTreeVersions = {};
    for (const [sha, declared] of Object.entries(treeVersions ?? {})) {
        if (reachable.has(sha)) reachableTreeVersions[sha] = declared;
    }
    findings.push(...findOrphanTags(tagShas, reachable, remotePublishedTagShas), ...findWrongTreeTags(tagShas, reachableTreeVersions));
    return {
        findings,
        checked: commits.length,
        exempted: Object.keys(exempt),
        exemptionSummary: describeExemptions(exempt),
        rollbackExemptions,
    };
}

/**
 * I/O adapter: read everything the pure core needs from a repository working
 * tree (CHANGELOG text, log records, tags, rev-list reachability, per-tag tree
 * versions). Throws if git or the CHANGELOG cannot be read, so the caller fails
 * loudly.
 */
export function collectReleaseIntegrityInput({ repoRoot = REPO_ROOT, changelogPath = DEFAULT_CHANGELOG } = {}) {
    const changelogText = readFileSync(changelogPath, "utf8");
    const records = readReleaseRecords(repoRoot);
    const tagVersions = readTagVersions(repoRoot);
    const tagShas = readTagCommitShas(repoRoot);
    const headShas = new Set(git(repoRoot, ["rev-list", "HEAD"]).split(/\r?\n/).filter(Boolean));
    const remotePublishedTagShas = readRemoteTagShas(repoRoot);
    const treeVersions = {};
    for (const sha of Object.values(tagShas)) {
        if (headShas.has(sha)) treeVersions[sha] = readTreeVersion(repoRoot, sha);
    }
    return { changelogText, records, tagVersions, tagShas, headShas, treeVersions, remotePublishedTagShas };
}

/**
 * Stable entry point: collect the repository data (git + filesystem) and run
 * the pure gate on it. Same public signature as before the purity refactor
 * (issue #295 follow-up), so the CLI and existing tests keep working.
 */
export function runIntegrity({ repoRoot = REPO_ROOT, changelogPath = DEFAULT_CHANGELOG, extraAllow = [] } = {}) {
    return checkReleaseIntegrity({ ...collectReleaseIntegrityInput({ repoRoot, changelogPath }), extraAllow });
}

function cloneExemptionTable(table) {
    const out = {};
    for (const [version, entry] of Object.entries(table)) {
        out[version] = typeof entry === "string" ? entry : { ...entry, bumpShas: [...(entry.bumpShas ?? [])] };
    }
    return out;
}

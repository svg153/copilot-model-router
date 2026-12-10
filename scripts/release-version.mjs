// Computes the next version for the extension manifest (package.json).
// Issue #934: semantic-versioned bumps instead of patch-only. The release
// workflow runs it as `node scripts/release-version.mjs <current>
// --commits-from <lastTag>`; the bump kind is derived from the conventional
// commit messages in that range (classifyBump). Bare `<current>` keeps the
// historical patch-only behavior for backward compatibility.
// model-router/test/release-version.test.mjs covers it with a lazy import so
// installed copies (install.ps1 does not copy scripts/) skip instead of failing
// to load.

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SEMVER = /^\d+\.\d+\.\d+$/;
const BUMP_KINDS = new Set(["major", "minor", "patch"]);

// `feat:`, `feat(scope):` — conventional-commit feature subjects. The optional
// `!` (breaking) is handled separately by the bang check in classifyBump.
const FEAT_SUBJECT = /^feat(\([^)]*\))?:/;
// `type!: ...` bang subjects (feat!:, refactor!:, ...) are breaking changes.
const BANG_SUBJECT = /^[a-z]+(\([^)]*\))?!:/;
// Conventional-commits breaking footer: `BREAKING CHANGE:` (also `BREAKING-CHANGE:`).
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE\s*:/m;

/**
 * Computes the next version from `current` (x.y.z) by bumping the given kind.
 * major resets minor+patch, minor resets patch, patch is the historical
 * default. Invalid versions or kinds throw.
 *
 * @param {string} current - Current version, bare x.y.z.
 * @param {"major"|"minor"|"patch"} [kind] - Component to bump (default "patch").
 * @returns {string} The next version.
 */
export function nextVersion(current, kind = "patch") {
    const normalized = String(current).trim();
    if (!SEMVER.test(normalized)) {
        throw new Error(`not a release version (expected x.y.z): ${current}`);
    }
    if (!BUMP_KINDS.has(kind)) {
        throw new Error(`not a bump kind (expected major|minor|patch): ${kind}`);
    }
    const [major, minor, patch] = normalized.split(".").map(Number);
    if (kind === "major") return `${major + 1}.0.0`;
    if (kind === "minor") return `${major}.${minor + 1}.0`;
    return `${major}.${minor}.${patch + 1}`;
}

/**
 * Pure classifier: decides the bump kind from a list of (possibly multi-line)
 * commit messages. Only the FIRST line (the subject) is matched for feature
 * detection, so `feat:` mentioned in a body never counts; `BREAKING CHANGE:`
 * footers and `type!:` bang subjects count anywhere in the message.
 *
 * @param {string[]} commitMessages - Commit messages (full bodies ok).
 * @returns {"major"|"minor"|"patch"} The highest kind implied by the list.
 */
export function classifyBump(commitMessages) {
    let sawFeat = false;
    for (const raw of commitMessages ?? []) {
        const message = String(raw ?? "");
        const subject = String(message.split("\n")[0] ?? "").trim();
        if (BREAKING_FOOTER.test(message)) return "major";
        if (BANG_SUBJECT.test(subject)) return "major";
        if (FEAT_SUBJECT.test(subject)) sawFeat = true;
    }
    return sawFeat ? "minor" : "patch";
}

/**
 * Reads the full commit messages in `<tag>..HEAD` via git. Returns them
 * split per commit (NUL-separated `--format` output). Throws when git fails
 * (unknown tag, not a repo); callers decide the fallback.
 *
 * @param {string} tag - Base tag for the range (e.g. "v1.0.194").
 * @returns {string[]} One entry per commit message.
 */
export function commitMessagesSince(tag) {
    const out = execFileSync(
        "git",
        ["log", "--format=%x00%B", `${tag}..HEAD`],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    return out.split("\0").filter((m) => m.trim().length > 0);
}

const USAGE = "usage: node scripts/release-version.mjs <x.y.z> [--bump major|minor|patch] [--commits-from <tag>]";

const isCli = import.meta.url === pathToFileURL(process.argv[1] ?? "").href;
if (isCli) {
    const args = process.argv.slice(2);
    let current;
    let kind;
    let commitsFrom;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--bump") {
            kind = args[++i];
        } else if (arg === "--commits-from") {
            commitsFrom = args[++i];
        } else if (current === undefined) {
            current = arg;
        } else {
            console.error(`unknown argument: ${arg}`);
            console.error(USAGE);
            process.exit(1);
        }
    }
    if (current === undefined) {
        console.error(USAGE);
        process.exit(1);
    }
    try {
        if (commitsFrom !== undefined && kind === undefined) {
            try {
                kind = classifyBump(commitMessagesSince(commitsFrom));
            } catch (error) {
                // Conservative fallback: an unreadable range (shallow clone,
                // unknown tag) must not fail the release; it degrades to the
                // historical patch-only bump with a loud warning.
                console.error(
                    `warning: could not read commits since ${commitsFrom} (${error.message}); falling back to patch`,
                );
                kind = "patch";
            }
        }
        console.log(nextVersion(current, kind ?? "patch"));
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}

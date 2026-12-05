#!/usr/bin/env node
// Prepends a Keep a Changelog section for one release to CHANGELOG.md,
// converting the GitHub release-notes body (the `--generate-notes` output
// published by release.yml) into a version entry.
//
// The release workflow runs it as:
//   node scripts/update-changelog.mjs --tag "v${NEXT}" --body-file release-notes.md
// and commits the result to main with [skip ci]. model-router/test/
// update-changelog.test.mjs covers it with a lazy import so installed copies
// (install.ps1 does not copy scripts/) skip instead of failing to load.
//
// Behaviour:
//   - --body-file: path to the release body text, or "-" for stdin.
//   - --date: ISO date for the heading (defaults to today, UTC).
//   - --changelog: target file (defaults to CHANGELOG.md at the repo root).
//   - Idempotent: if the tag already has a section the file is left untouched
//     and the script prints "unchanged".

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CHANGELOG = resolve(REPO_ROOT, "CHANGELOG.md");

const HEADER = [
    "# Changelog",
    "",
    "Histórico de versiones de la extensión model-router. Todas las notas",
    "destacadas de cada release se documentan en este archivo.",
    "El formato sigue [Keep a Changelog](https://keepachangelog.com/es/1.1.0/).",
    "",
    "All notable changes to the model-router extension are documented here.",
    "This file is updated automatically by `release.yml` after every GitHub",
    "release, so its entries mirror the published release notes.",
    "",
].join("\n");

// "* Title by @author in https://github.com/o/r/pull/123" (one --generate-notes bullet).
const PR_BULLET = /^\*\s+(.+?)\s+by\s+@\S+\s+in\s+(https?:\/\/\S+\/pull\/(\d+))\s*$/;
// "**Full Changelog**: https://github.com/o/r/compare/v1...v2"
const FULL_CHANGELOG_LINE = /\*\*Full Changelog\*\*:\s*(\S+)/;
// New Contributors lists are not release changes; drop them.
const IGNORED_HEADING = /^##\s+New Contributors/i;

/** Normalize CRLF (Windows checkouts, gh output) to LF. */
export function normalizeEol(text) {
    return String(text).replace(/\r\n/g, "\n");
}

/**
 * Parse a GitHub release-notes body into CHANGELOG bullet lines.
 * Returns { bullets: string[], compareUrl: string | null }.
 */
export function parseReleaseBody(body) {
    const bullets = [];
    let compareUrl = null;
    let inIgnoredSection = false;
    for (const line of normalizeEol(body).split("\n")) {
        const full = line.match(FULL_CHANGELOG_LINE);
        if (full) {
            compareUrl = full[1];
            continue;
        }
        if (IGNORED_HEADING.test(line)) {
            inIgnoredSection = true;
            continue;
        }
        if (/^##\s/.test(line)) inIgnoredSection = false;
        if (inIgnoredSection) continue;
        const m = line.match(PR_BULLET);
        if (m) bullets.push(`- ${m[1]} ([#${m[3]}](${m[2]}))`);
    }
    return { bullets, compareUrl };
}

/**
 * Build the markdown section for one release: heading + bullets.
 * tag may be "v1.2.3" or "1.2.3".
 */
export function buildSection(tag, body, date) {
    const version = tag.replace(/^v/, "");
    const { bullets, compareUrl } = parseReleaseBody(body);
    const isoDate =
        date ?? new Date().toISOString().slice(0, 10);
    const lines = [`## [${version}] - ${isoDate}`, ""];
    if (bullets.length > 0) {
        lines.push(...bullets);
    } else if (compareUrl) {
        lines.push(`- No pull requests recorded in the release notes. See the [full diff](${compareUrl}).`);
    } else {
        lines.push("- No pull requests recorded in the release notes.");
    }
    lines.push("");
    return lines.join("\n") + "\n";
}

/** True when the changelog already documents this version. */
export function hasVersion(changelog, tag) {
    const version = tag.replace(/^v/, "");
    return new RegExp(`^## \\[${version.replace(/\./g, "\\.")}\\]`, "m").test(changelog);
}

/**
 * Insert the section for tag at the top of the version list (right before the
 * first existing "## [" heading), so the file stays newest-first. Idempotent:
 * returns the input unchanged when the version is already present.
 */
export function prependSection(changelog, section, tag) {
    const existing = normalizeEol(changelog);
    if (hasVersion(existing, tag)) return existing;
    const firstHeading = existing.search(/^## \[/m);
    if (firstHeading === -1) {
        return existing.replace(/\s*$/, "\n\n") + section;
    }
    return existing.slice(0, firstHeading) + section + existing.slice(firstHeading);
}

/** Create a fresh changelog (header only) if the file does not exist yet. */
export function ensureChangelog(path) {
    if (existsSync(path)) return normalizeEol(readFileSync(path, "utf8"));
    return HEADER;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const isCli = process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

function parseArgs(argv) {
    const opts = {};
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === "--body-file" || key === "--tag" || key === "--date" || key === "--changelog") {
            const name = key.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase());
            opts[name] = argv[++i];
        } else {
            throw new Error(`unknown argument: ${key}`);
        }
    }
    if (!opts.tag || !opts.bodyFile) {
        throw new Error("usage: node scripts/update-changelog.mjs --tag vX.Y.Z --body-file <path|-> [--date YYYY-MM-DD] [--changelog <path>]");
    }
    if (!/^v?\d+\.\d+\.\d+$/.test(opts.tag)) {
        throw new Error(`not a release version (expected x.y.z or vx.y.z): ${opts.tag}`);
    }
    return opts;
}

if (isCli) {
    try {
        const opts = parseArgs(process.argv.slice(2));
        const body = opts.bodyFile === "-"
            ? readFileSync(0, "utf8")
            : readFileSync(opts.bodyFile, "utf8");
        const changelogPath = opts.changelog ? resolve(opts.changelog) : DEFAULT_CHANGELOG;
        const current = ensureChangelog(changelogPath);
        if (hasVersion(current, opts.tag)) {
            console.log(`unchanged — ${opts.tag} already documented in ${changelogPath}`);
            process.exit(0);
        }
        const section = buildSection(opts.tag, body, opts.date);
        writeFileSync(changelogPath, prependSection(current, section, opts.tag), "utf8");
        console.log(`updated ${changelogPath} with ${opts.tag}`);
    } catch (error) {
        console.error(error.message);
        process.exit(1);
    }
}

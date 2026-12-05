// Tests for scripts/update-changelog.mjs. Mirrors release-version.test.mjs:
// an installed copy (install.ps1) has model-router/test/ but no scripts/, so
// the sentinel below skips these tests there and the import stays lazy.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "update-changelog.mjs");

const REPO_ONLY_SKIP = existsSync(SCRIPT)
    ? false
    : "installed copy: scripts/update-changelog.mjs is not present (repo-only test)";

const SAMPLE_BODY = [
    "## What's Changed",
    "* feat: alpha thing by @svg153 in https://github.com/o/r/pull/10",
    "* fix: beta quirk — with dash by @svg153 in https://github.com/o/r/pull/11",
    "",
    "## New Contributors",
    "* @someone made their first contribution in https://github.com/o/r/pull/11",
    "",
    "**Full Changelog**: https://github.com/o/r/compare/v1.0.0...v1.0.1",
].join("\n");

test("parseReleaseBody converts bullets to changelog links and drops contributors", { skip: REPO_ONLY_SKIP }, async () => {
    const { parseReleaseBody } = await import("../../scripts/update-changelog.mjs");
    const { bullets, compareUrl } = parseReleaseBody(SAMPLE_BODY);
    assert.deepEqual(bullets, [
        "- feat: alpha thing ([#10](https://github.com/o/r/pull/10))",
        "- fix: beta quirk — with dash ([#11](https://github.com/o/r/pull/11))",
    ]);
    assert.equal(compareUrl, "https://github.com/o/r/compare/v1.0.0...v1.0.1");
});

test("buildSection headings use the bare version and given date", { skip: REPO_ONLY_SKIP }, async () => {
    const { buildSection } = await import("../../scripts/update-changelog.mjs");
    const section = buildSection("v1.0.1", SAMPLE_BODY, "2026-12-05");
    assert.ok(section.startsWith("## [1.0.1] - 2026-12-05\n"));
    assert.ok(section.includes("- feat: alpha thing ([#10](https://github.com/o/r/pull/10))\n"));
});

test("buildSection without PR bullets falls back to the full-diff link", { skip: REPO_ONLY_SKIP }, async () => {
    const { buildSection } = await import("../../scripts/update-changelog.mjs");
    const section = buildSection("1.0.2", "**Full Changelog**: https://github.com/o/r/compare/v1.0.1...v1.0.2", "2026-12-05");
    assert.ok(section.startsWith("## [1.0.2] - 2026-12-05\n"));
    assert.ok(section.includes("[full diff](https://github.com/o/r/compare/v1.0.1...v1.0.2)"));
});

test("prependSection keeps newest-first order and is idempotent", { skip: REPO_ONLY_SKIP }, async () => {
    const { prependSection, buildSection, hasVersion } = await import("../../scripts/update-changelog.mjs");
    const base = "# Changelog\n\nintro\n\n## [1.0.1] - 2026-12-04\n\n- old ([#1](u))\n\n";
    const once = prependSection(base, buildSection("v1.0.2", SAMPLE_BODY, "2026-12-05"), "v1.0.2");
    assert.ok(once.indexOf("## [1.0.2]") < once.indexOf("## [1.0.1]"), "new section lands first");
    const twice = prependSection(once, buildSection("v1.0.2", SAMPLE_BODY, "2026-12-05"), "v1.0.2");
    assert.equal(twice, once, "already-documented version leaves the file untouched");
    assert.ok(hasVersion(once, "1.0.2"));
    assert.ok(!hasVersion(base, "v1.0.9"));
});

test("prependSection appends when no version heading exists yet", { skip: REPO_ONLY_SKIP }, async () => {
    const { prependSection, buildSection } = await import("../../scripts/update-changelog.mjs");
    const base = "# Changelog\n\nheader only\n";
    const out = prependSection(base, buildSection("v1.0.1", SAMPLE_BODY, "2026-12-05"), "v1.0.1");
    assert.ok(out.indexOf("## [1.0.1]") > base.indexOf("header only"));
});

test("CLI updates the target changelog and is unchanged on re-run", { skip: REPO_ONLY_SKIP }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "upd-changelog-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bodyFile = join(dir, "notes.md");
    const changelog = join(dir, "CHANGELOG.md");
    writeFileSync(bodyFile, SAMPLE_BODY, "utf8");

    const run = spawnSync(process.execPath, [
        SCRIPT, "--tag", "v1.0.1", "--date", "2026-12-05",
        "--body-file", bodyFile, "--changelog", changelog,
    ], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /updated/);
    const first = readFileSync(changelog, "utf8");
    assert.ok(first.includes("## [1.0.1] - 2026-12-05"));
    assert.ok(first.startsWith("# Changelog"), "header is created when the file is missing");

    const rerun = spawnSync(process.execPath, [
        SCRIPT, "--tag", "v1.0.1", "--body-file", bodyFile, "--changelog", changelog,
    ], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.match(rerun.stdout, /unchanged/);
    assert.equal(readFileSync(changelog, "utf8"), first, "re-run is a no-op");
});

test("CLI rejects invalid tags and missing arguments with exit 1", { skip: REPO_ONLY_SKIP }, () => {
    const badTag = spawnSync(process.execPath, [SCRIPT, "--tag", "nope", "--body-file", "x"], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(badTag.status, 1);
    assert.match(badTag.stderr, /not a release version/);

    const noArgs = spawnSync(process.execPath, [SCRIPT], { cwd: REPO_ROOT, encoding: "utf8" });
    assert.equal(noArgs.status, 1);
    assert.match(noArgs.stderr, /usage/);
});

test("repo CHANGELOG.md is well formed: sections descending from package.json version", { skip: REPO_ONLY_SKIP }, async () => {
    const changelog = readFileSync(join(REPO_ROOT, "CHANGELOG.md"), "utf8");
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    const versions = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]);
    assert.ok(versions.length >= 46, `expected at least 46 version sections, got ${versions.length}`);
    assert.equal(versions[0], pkg.version, "top section is the current release");
    const asNum = (v) => v.split(".").map(Number);
    for (let i = 1; i < versions.length; i++) {
        const [a, b] = [asNum(versions[i - 1]), asNum(versions[i])];
        const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
        assert.ok(cmp > 0, `sections must descend: ${versions[i - 1]} before ${versions[i]}`);
    }
    assert.ok(/^# Changelog/m.test(changelog));
});

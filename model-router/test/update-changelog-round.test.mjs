// Tests for the round mode of scripts/update-changelog.mjs (issue #921):
// generating a Software Factory round summary section from the factory
// state.json and/or merged-PR JSON. Mirrors update-changelog.test.mjs: the
// sentinel skips these tests in installed copies (no scripts/) and the import
// stays lazy.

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

const STATE = {
    prs: [
        { number: 902, url: "https://github.com/o/r/pull/902", round: 35, status: "merged", closes: [892] },
        { number: 901, url: "https://github.com/o/r/pull/901", round: 35, status: "merged" },
        { number: 900, url: "https://github.com/o/r/pull/900", round: 34, status: "merged" },
        { number: 903, url: "https://github.com/o/r/pull/903", round: 35, status: "open" },
        { number: "904", url: "https://github.com/o/r/pull/904", round: 35, status: "merged" },
    ],
};

const PRS_JSON = JSON.stringify([
    { number: 902, title: "fix: harden prompt safety", url: "https://github.com/o/r/pull/902" },
    { number: 901, title: "chore: cosmetic debt", url: "https://github.com/o/r/pull/901" },
    { number: 905, title: "feat: playground", url: "https://github.com/o/r/pull/905" },
    { title: "no number, skipped" },
]);

test("selectRoundPrs keeps only merged PRs of the round, sorted by number", { skip: REPO_ONLY_SKIP }, async () => {
    const { selectRoundPrs } = await import("../../scripts/update-changelog.mjs");
    const prs = selectRoundPrs(STATE, 35);
    assert.deepEqual(prs.map((p) => p.number), [901, 902, 904]);
    assert.deepEqual(prs.find((p) => p.number === 902).closes, [892]);
    assert.deepEqual(selectRoundPrs({}, 35), []);
    assert.deepEqual(selectRoundPrs(null, 35), []);
    assert.deepEqual(selectRoundPrs({ prs: "not-an-array" }, 35), []);
});

test("parsePrJsonList parses gh pr list JSON and skips entries without number", { skip: REPO_ONLY_SKIP }, async () => {
    const { parsePrJsonList } = await import("../../scripts/update-changelog.mjs");
    const list = parsePrJsonList(PRS_JSON);
    assert.deepEqual(list.map((p) => p.number), [901, 902, 905]);
    assert.equal(list[1].title, "fix: harden prompt safety");
    assert.throws(() => parsePrJsonList("{not json"), /not valid JSON/);
    assert.throws(() => parsePrJsonList('{"number": 1}'), /JSON array/);
});

test("mergeRoundPrs enriches titles and appends new PRs, sorted", { skip: REPO_ONLY_SKIP }, async () => {
    const { selectRoundPrs, parsePrJsonList, mergeRoundPrs } = await import("../../scripts/update-changelog.mjs");
    const merged = mergeRoundPrs(selectRoundPrs(STATE, 35), parsePrJsonList(PRS_JSON));
    assert.deepEqual(merged.map((p) => p.number), [901, 902, 904, 905]);
    assert.equal(merged[1].title, "fix: harden prompt safety");
    assert.deepEqual(merged[1].closes, [892]);
    assert.equal(merged[3].title, "feat: playground");
});

test("buildRoundSection renders heading, count and bullets with closes suffix", { skip: REPO_ONLY_SKIP }, async () => {
    const { buildRoundSection, selectRoundPrs, parsePrJsonList, mergeRoundPrs } = await import("../../scripts/update-changelog.mjs");
    const prs = mergeRoundPrs(selectRoundPrs(STATE, 35), parsePrJsonList(PRS_JSON));
    const section = buildRoundSection({ round: 35, prs, date: "2026-12-09" });
    assert.ok(section.startsWith("## Round 35 — 2026-12-09\n"));
    assert.ok(section.includes("4 merged PRs.\n"));
    assert.ok(section.includes("- fix: harden prompt safety ([#902](https://github.com/o/r/pull/902)) — closes #892\n"));
    assert.ok(section.includes("- chore: cosmetic debt ([#901](https://github.com/o/r/pull/901))\n"));
    // No title in state.json only -> fallback bullet, no closes suffix.
    const bare = buildRoundSection({ round: 35, prs: selectRoundPrs(STATE, 35), date: "2026-12-09" });
    assert.ok(bare.includes("- PR #901 ([#901](https://github.com/o/r/pull/901))\n"));
});

test("buildRoundSection handles the empty round and the unlabeled summary", { skip: REPO_ONLY_SKIP }, async () => {
    const { buildRoundSection } = await import("../../scripts/update-changelog.mjs");
    const empty = buildRoundSection({ round: 35, prs: [], date: "2026-12-09" });
    assert.ok(empty.includes("No merged PRs recorded for round 35."));
    const unlabeled = buildRoundSection({ round: null, prs: [], date: "2026-12-09" });
    assert.ok(unlabeled.startsWith("## Round summary — 2026-12-09\n"));
    assert.ok(unlabeled.includes("No merged PRs recorded."));
});

test("CLI round mode writes the section from state-file + prs-json", { skip: REPO_ONLY_SKIP }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "round-changelog-"));
    try {
        const stateFile = join(dir, "state.json");
        const prsFile = join(dir, "prs.json");
        const outFile = join(dir, "section.md");
        writeFileSync(stateFile, JSON.stringify(STATE), "utf8");
        writeFileSync(prsFile, PRS_JSON, "utf8");
        const res = spawnSync(process.execPath, [
            SCRIPT, "--round", "35", "--state-file", stateFile, "--prs-json", prsFile,
            "--output", outFile, "--date", "2026-12-09",
        ], { encoding: "utf8" });
        assert.equal(res.status, 0, res.stderr);
        const section = readFileSync(outFile, "utf8");
        assert.ok(section.startsWith("## Round 35 — 2026-12-09\n"));
        assert.ok(section.includes("- feat: playground ([#905](https://github.com/o/r/pull/905))\n"));
        assert.ok(!section.includes("pull/900"), "round 34 PR must be excluded");
        assert.ok(!section.includes("pull/903"), "open PR must be excluded");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI round mode works with prs-json alone (CI mode without state file)", { skip: REPO_ONLY_SKIP }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "round-changelog-"));
    try {
        const prsFile = join(dir, "prs.json");
        writeFileSync(prsFile, PRS_JSON, "utf8");
        const res = spawnSync(process.execPath, [
            SCRIPT, "--prs-json", prsFile, "--output", "-", "--date", "2026-12-09",
        ], { encoding: "utf8" });
        assert.equal(res.status, 0, res.stderr);
        assert.ok(res.stdout.startsWith("## Round summary — 2026-12-09\n"));
        assert.ok(res.stdout.includes("3 merged PRs."));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("CLI round mode rejects a non-numeric round and a missing source", { skip: REPO_ONLY_SKIP }, async () => {
    const badRound = spawnSync(process.execPath, [SCRIPT, "--round", "abc", "--prs-json", "-"], { encoding: "utf8", input: "[]" });
    assert.equal(badRound.status, 1);
    assert.match(badRound.stderr, /--round must be a positive integer/);
    const noSource = spawnSync(process.execPath, [SCRIPT, "--round", "35"], { encoding: "utf8" });
    assert.equal(noSource.status, 1);
    assert.match(noSource.stderr, /needs --state-file and\/or --prs-json/);
});

test("CLI release mode is unchanged: --tag still required without round args", { skip: REPO_ONLY_SKIP }, async () => {
    const res = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /--tag vX\.Y\.Z --body-file/);
    assert.match(res.stderr, /--round <N>/);
});

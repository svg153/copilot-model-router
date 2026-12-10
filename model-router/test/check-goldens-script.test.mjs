// Tests for scripts/check-goldens.mjs: the byte-exact CI guard against stale
// golden pins (issue #922). The guard must fail when a committed golden was
// altered on purpose (stale, missing or orphaned) and pass once the pin is
// regenerated — the acceptance criterion of the issue.
//
// install.ps1 ships model-router/ but not scripts/ or .github/, so every test
// is skipped in an installed copy instead of failing; the import below is
// guarded for the same reason.

import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "check-goldens.mjs");
const GOLDEN_DIR = join(HERE, "__golden__");
const WORKFLOW = join(REPO_ROOT, ".github", "workflows", "test.yml");

const REPO_ONLY_SKIP = existsSync(SCRIPT) && existsSync(WORKFLOW)
    ? false
    : "installed copy: scripts/ and .github/ are not part of the install";

// Guarded: an installed copy has neither script, so these imports never run.
const guard = REPO_ONLY_SKIP ? null : await import("../../scripts/check-goldens.mjs");
const updateGoldens = REPO_ONLY_SKIP ? null : await import("../../scripts/update-goldens.mjs");
const { parseArgs, checkGoldens, main } = guard ?? {};
const { buildGoldens } = updateGoldens ?? {};

/** console output of one main() call, plus its exit code. */
async function run(options = {}) {
    const out = [];
    const err = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args) => out.push(args.join(" "));
    console.error = (...args) => err.push(args.join(" "));
    try {
        const code = await main(options);
        return { code, out: out.join("\n"), err: err.join("\n") };
    } finally {
        console.log = log;
        console.error = error;
    }
}

/** A throwaway copy of the real golden dir, removed after the test. */
function makeBox(t) {
    const parent = mkdtempSync(join(tmpdir(), "check-goldens-box-"));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    const goldenDir = join(parent, "__golden__");
    cpSync(GOLDEN_DIR, goldenDir, { recursive: true });
    return { parent, goldenDir };
}

test("package.json exposes the byte-exact guard command", { skip: REPO_ONLY_SKIP }, () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.scripts["goldens:guard"], "node scripts/check-goldens.mjs");
});

test("test.yml runs the guard as a CI step (#922 deliverable)", { skip: REPO_ONLY_SKIP }, () => {
    const workflow = readFileSync(WORKFLOW, "utf8");
    assert.match(workflow, /npm run goldens:guard/);
});

test("the committed pins are in sync (guard passes on a clean tree)", { skip: REPO_ONLY_SKIP }, async () => {
    const { results, orphans } = await checkGoldens();
    assert.deepEqual(orphans, []);
    const stale = results.filter((entry) => entry.status !== "ok");
    assert.deepEqual(stale, [], `stale goldens on a clean tree: ${JSON.stringify(stale)}`);
    assert.ok(results.length >= 15, `expected every pinned golden to be checked, found ${results.length}`);
});

test("an intentionally altered golden makes the guard fail (issue acceptance)", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    const target = join(box.goldenDir, "client-core.js");
    writeFileSync(target, readFileSync(target, "utf8") + "\n// deliberate drift\n", "utf8");

    const { results } = await checkGoldens({ goldenDir: box.goldenDir, tmpParent: box.parent });
    assert.equal(results.find((entry) => entry.file === "client-core.js").status, "differs");

    const { code, err } = await run({ goldenDir: box.goldenDir, tmpParent: box.parent });
    assert.equal(code, 1);
    assert.match(err, /client-core\.js: differs/);
    assert.match(err, /stale goldens detected/);
});

test("a regenerated golden makes the guard pass again", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    const target = join(box.goldenDir, "client-core.js");
    writeFileSync(target, "// stale\n", "utf8");
    assert.equal((await run({ goldenDir: box.goldenDir, tmpParent: box.parent })).code, 1);

    // The documented repair: rewrite the pin with the current renderer output.
    const entries = await buildGoldens();
    const rendered = entries.find((entry) => entry.file === "client-core.js");
    writeFileSync(target, rendered.content, "utf8");

    const { code, out } = await run({ goldenDir: box.goldenDir, tmpParent: box.parent });
    assert.equal(code, 0);
    assert.match(out, /OK/);
});

test("a missing golden fails the guard", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    rmSync(join(box.goldenDir, "client-sse.js"), { force: true });

    const { results } = await checkGoldens({ goldenDir: box.goldenDir, tmpParent: box.parent });
    assert.equal(results.find((entry) => entry.file === "client-sse.js").status, "missing");

    const { code, err } = await run({ goldenDir: box.goldenDir, tmpParent: box.parent });
    assert.equal(code, 1);
    assert.match(err, /client-sse\.js: missing/);
});

test("an orphan golden fails the guard", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    writeFileSync(join(box.goldenDir, "client-ghost.js"), "// nobody pins me\n", "utf8");

    const { orphans } = await checkGoldens({ goldenDir: box.goldenDir, tmpParent: box.parent });
    assert.deepEqual(orphans, ["client-ghost.js"]);

    const { code, err } = await run({ goldenDir: box.goldenDir, tmpParent: box.parent });
    assert.equal(code, 1);
    assert.match(err, /orphan: client-ghost\.js/);
});

test("the guard never leaves its temp dir behind", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    await checkGoldens({ goldenDir: box.goldenDir, tmpParent: box.parent });
    const leftovers = readdirSync(box.parent).filter((name) => name.startsWith("check-goldens-"));
    assert.deepEqual(leftovers, []);
});

test("parseArgs accepts only --help", { skip: REPO_ONLY_SKIP }, () => {
    assert.deepEqual(parseArgs([]), { help: false, errors: [] });
    assert.deepEqual(parseArgs(["--help"]), { help: true, errors: [] });
    assert.deepEqual(parseArgs(["-h"]), { help: true, errors: [] });
    assert.ok(parseArgs(["--check"]).errors.some((e) => /unexpected argument/i.test(e)));
    assert.ok(parseArgs(["extra"]).errors.some((e) => /unexpected argument/i.test(e)));
});

test("a usage error exits 2 and --help exits 0", { skip: REPO_ONLY_SKIP }, async () => {
    const bad = await run({ argv: ["--frobnicate"] });
    assert.equal(bad.code, 2);
    assert.match(bad.err, /unexpected argument: --frobnicate/);

    const help = await run({ argv: ["--help"] });
    assert.equal(help.code, 0);
    assert.match(help.out, /usage: node scripts\/check-goldens\.mjs/);
});

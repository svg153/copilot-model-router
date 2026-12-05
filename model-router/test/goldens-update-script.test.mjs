// Tests for scripts/update-goldens.mjs: the only supported way to refresh the
// golden pins in model-router/test/__golden__ (issue #261).
//
// Two properties are pinned here:
//   1. A write needs an explicit human decision (--yes / -y / UPDATE_GOLDENS=1).
//      Without it the script fails, and --check / --dry-run never touch a byte.
//   2. `npm test` still fails on drift: the end-to-end test copies the renderer,
//      the goldens and renderer-golden.test.mjs into a temp tree, corrupts one
//      pin, shows the suite goes red and stays red until a confirmed update runs.
//
// install.ps1 ships model-router/ but not scripts/, so every test is skipped in
// an installed copy instead of failing; the import below is guarded for the
// same reason.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "update-goldens.mjs");
const ALIAS = join(REPO_ROOT, "scripts", "regen-golden.mjs");
const GOLDEN_DIR = join(HERE, "__golden__");

const REPO_ONLY_SKIP = existsSync(SCRIPT) && existsSync(ALIAS)
    ? false
    : "installed copy: scripts/ is not part of the install";

// Guarded: an installed copy has neither script, so this import never runs.
const goldens = REPO_ONLY_SKIP ? null : await import("../../scripts/update-goldens.mjs");
const { GOLDENS, FIXTURE_MODULE, CONFIRM_ENV, parseArgs, isConfirmed, main } = goldens ?? {};

/** console output of one main() call, plus its exit code. */
async function run(argv, env = {}, options = {}) {
    const out = [];
    const err = [];
    const log = console.log;
    const error = console.error;
    console.log = (...args) => out.push(args.join(" "));
    console.error = (...args) => err.push(args.join(" "));
    try {
        const code = await main({ argv, env, ...options });
        return { code, out: out.join("\n"), err: err.join("\n") };
    } finally {
        console.log = log;
        console.error = error;
    }
}

/**
 * Isolated golden dir + stub renderer: no test below can read or write a real
 * pin. Each stub module exports a distinct constant string, and the document
 * entry exports a renderHtml function, like the real renderer.
 */
function makeBox(t) {
    const dir = mkdtempSync(join(tmpdir(), "goldens-box-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const contentFor = (entry) => `/* ${entry.file} stub */`;
    const load = async (modulePath) => {
        if (modulePath === FIXTURE_MODULE) return { FIXTURE: { id: "stub" } };
        const entry = GOLDENS.find((candidate) => candidate.module === modulePath);
        if (!entry) throw new Error(`unexpected import: ${modulePath}`);
        return entry.document
            ? { [entry.export]: () => contentFor(entry) }
            : { [entry.export]: contentFor(entry) };
    };
    const written = [];
    const removed = [];
    return {
        dir,
        written,
        removed,
        contentFor,
        options: {
            goldenDir: dir,
            load,
            write: (path, content) => {
                written.push({ path, content });
                writeFileSync(path, content, "utf8");
            },
            remove: (path) => {
                removed.push(path);
                rmSync(path, { force: true });
            },
        },
    };
}

/** Write the stub-renderer content of every entry (or all but `except`) to dir. */
function seed(dir, box, { except = [] } = {}) {
    for (const entry of GOLDENS) {
        if (except.includes(entry.file)) continue;
        writeFileSync(join(dir, entry.file), box.contentFor(entry), "utf8");
    }
}

/** sha256 over every real golden file, so "nothing was written" is provable. */
function hashPins() {
    return readdirSync(GOLDEN_DIR)
        .sort()
        .map((name) => `${name}:${createHash("sha256").update(readFileSync(join(GOLDEN_DIR, name))).digest("hex")}`)
        .join("|");
}

// ----------------------------------------------------------- the registry ----

/**
 * Environment for the child processes used by the end-to-end test. The test
 * runner exports NODE_TEST_CONTEXT, and a nested `node --test` that inherits it
 * silently skips every file (it assumes it is already inside a run), which would
 * make the drift assertions pass vacuously.
 */
function childEnv() {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    return env;
}

test("package.json exposes the controlled commands", { skip: REPO_ONLY_SKIP }, () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.scripts["goldens:update"], "node scripts/update-goldens.mjs");
    assert.equal(pkg.scripts["goldens:check"], "node scripts/update-goldens.mjs --check");
});

test("the registry can regenerate every golden pinned by the suite", { skip: REPO_ONLY_SKIP }, () => {
    const suite = readFileSync(join(HERE, "renderer-golden.test.mjs"), "utf8");
    const pins = [...suite.matchAll(/spec:\s*"\.\.\/renderer\/([^"]+)",\s*export:\s*"([^"]+)",\s*golden:\s*"([^"]+)"/g)];
    assert.ok(pins.length >= 8, `expected RENDERER_MODULE_GOLDENS pins in the suite, found ${pins.length}`);
    const byFile = new Map(GOLDENS.map((entry) => [entry.file, entry]));
    for (const [, module, exportName, golden] of pins) {
        const entry = byFile.get(golden);
        assert.ok(entry, `${golden} is pinned by the suite but the script cannot regenerate it`);
        assert.equal(entry.module, `model-router/renderer/${module}`, `${golden} regenerates from the wrong module`);
        assert.equal(entry.export, exportName, `${golden} reads the wrong export`);
    }
    assert.ok(byFile.has("renderer.html"), "the whole-document golden must be regenerable too");
});

test("the registry writes exactly the files that exist in __golden__", { skip: REPO_ONLY_SKIP }, () => {
    const expected = GOLDENS.map((entry) => entry.file).sort();
    assert.deepEqual(readdirSync(GOLDEN_DIR).sort(), expected);
});

// ---------------------------------------------------------------- the flags ----

test("parseArgs recognises every mode and the confirm flags", { skip: REPO_ONLY_SKIP }, () => {
    const empty = parseArgs([]);
    assert.deepEqual(
        { mode: empty.mode, confirm: empty.confirm, prune: empty.prune, help: empty.help, errors: empty.errors },
        { mode: "update", confirm: false, prune: false, help: false, errors: [] }
    );
    assert.equal(parseArgs(["--check"]).mode, "check");
    assert.equal(parseArgs(["--dry-run"]).mode, "dry-run");
    assert.equal(parseArgs(["--yes"]).confirm, true);
    assert.equal(parseArgs(["-y"]).confirm, true);
    assert.equal(parseArgs(["--yes", "--prune"]).prune, true);
    assert.equal(parseArgs(["--prune", "--yes"]).prune, true);
    assert.equal(parseArgs(["--help"]).help, true);
    assert.equal(parseArgs(["-h"]).help, true);
});

test("parseArgs rejects contradictory or unknown input", { skip: REPO_ONLY_SKIP }, () => {
    assert.ok(parseArgs(["--check", "--yes"]).errors.some((e) => /conflict/i.test(e)));
    assert.ok(parseArgs(["--check", "--dry-run"]).errors.some((e) => /conflict/i.test(e)));
    assert.ok(parseArgs(["--frobnicate"]).errors.some((e) => /unknown option/i.test(e)));
    assert.ok(parseArgs(["extra"]).errors.some((e) => /unexpected argument/i.test(e)));
    assert.ok(parseArgs(["--prune"]).errors.some((e) => /--yes/i.test(e)));
});

test("isConfirmed accepts the flag and a truthy UPDATE_GOLDENS only", { skip: REPO_ONLY_SKIP }, () => {
    assert.equal(isConfirmed({ confirm: true, env: {} }), true);
    assert.equal(isConfirmed({ confirm: false, env: { [CONFIRM_ENV]: "1" } }), true);
    assert.equal(isConfirmed({ confirm: false, env: { [CONFIRM_ENV]: "true" } }), true);
    assert.equal(isConfirmed({ confirm: false, env: { [CONFIRM_ENV]: "YES" } }), true);
    assert.equal(isConfirmed({ confirm: false, env: {} }), false);
    assert.equal(isConfirmed({ confirm: false, env: { [CONFIRM_ENV]: "" } }), false);
    assert.equal(isConfirmed({ confirm: false, env: { [CONFIRM_ENV]: "0" } }), false);
    assert.equal(isConfirmed({ confirm: false, env: { [CONFIRM_ENV]: "no" } }), false);
    assert.equal(isConfirmed({ confirm: false, env: { UPDATE_GOLDENS_OTHER: "1" } }), false);
});

test("USAGE documents the confirmation and the check mode", { skip: REPO_ONLY_SKIP }, () => {
    const { USAGE } = goldens;
    assert.match(USAGE, new RegExp(CONFIRM_ENV));
    assert.match(USAGE, /--check/);
    assert.match(USAGE, /--yes/);
});

// ------------------------------------------------------- the write gate ----

test("an unconfirmed update fails, writes nothing and says how to confirm", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    seed(box.dir, box, { except: ["styles.css"] });
    const res = await run([], {}, box.options);
    assert.equal(res.code, 1, "the run must fail without an explicit flag");
    assert.equal(box.written.length, 0);
    assert.deepEqual(readdirSync(box.dir).sort(), GOLDENS.filter((e) => e.file !== "styles.css").map((e) => e.file).sort());
    assert.match(res.err, /refusing to write goldens/i);
    assert.match(res.err, /--yes/);
    assert.match(res.err, new RegExp(CONFIRM_ENV));
});

test("--help prints usage and exits 0 without writing", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    const res = await run(["--help"], {}, box.options);
    assert.equal(res.code, 0);
    assert.match(res.out, /usage:/i);
    assert.equal(box.written.length, 0);
});

test("an unknown option exits 2 without writing", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    const res = await run(["--frobnicate"], {}, box.options);
    assert.equal(res.code, 2);
    assert.equal(box.written.length, 0);
});

test("--check is green when the pins match, and never writes", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    seed(box.dir, box);
    const res = await run(["--check"], {}, box.options);
    assert.equal(res.code, 0, `${res.out}\n${res.err}`);
    assert.match(res.out, new RegExp(`${GOLDENS.length} goldens match the renderer`));
    assert.equal(box.written.length, 0);
});

test("--check reports stale, missing and orphan pins and exits 1", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    seed(box.dir, box, { except: ["body.html"] });
    writeFileSync(join(box.dir, "styles.css"), "stale bytes\n", "utf8");
    writeFileSync(join(box.dir, "client-removed.js"), "orphan\n", "utf8");
    const res = await run(["--check"], {}, box.options);
    assert.equal(res.code, 1);
    assert.match(res.out, /styles\.css/);
    assert.match(res.out, /body\.html/);
    assert.match(res.out, /client-removed\.js/);
    assert.match(res.out + res.err, /golden drift detected/);
    assert.equal(box.written.length, 0, "--check must never write");
});

test("--dry-run describes the change and writes nothing", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    seed(box.dir, box);
    writeFileSync(join(box.dir, "body.html"), "stale bytes\n", "utf8");
    const res = await run(["--dry-run"], {}, box.options);
    assert.equal(res.code, 0, `${res.out}\n${res.err}`);
    assert.match(res.out, /body\.html/);
    assert.match(res.out, /would change/);
    assert.equal(box.written.length, 0);
    assert.equal(readFileSync(join(box.dir, "body.html"), "utf8"), "stale bytes\n");
});

test("--yes writes every changed pin and is idempotent", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    seed(box.dir, box, { except: ["client-bench.js"] });
    writeFileSync(join(box.dir, "styles.css"), "stale bytes\n", "utf8");
    const res = await run(["--yes"], {}, box.options);
    assert.equal(res.code, 0, `${res.out}\n${res.err}`);
    assert.equal(box.written.length, 2, `expected 2 writes, got ${JSON.stringify(box.written.map((w) => basename(w.path)))}`);
    for (const { path, content } of box.written) {
        assert.equal(readFileSync(path, "utf8"), content, "what was written must match the renderer byte-for-byte");
    }
    assert.match(res.out, /wrote 2 golden\(s\)/);
    // Second run: nothing left to change, so no write is issued at all.
    const again = await run(["--yes"], {}, {
        ...box.options,
        write: () => { throw new Error("an up-to-date run must not rewrite a golden"); },
    });
    assert.equal(again.code, 0, `${again.out}\n${again.err}`);
    assert.match(again.out, /no golden changed/);
});

test(`${CONFIRM_ENV}=1 authorizes the write without the flag`, { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    const res = await run([], { [CONFIRM_ENV]: "1" }, box.options);
    assert.equal(res.code, 0, `${res.out}\n${res.err}`);
    assert.equal(box.written.length, GOLDENS.length);
});

test("--prune deletes orphan pins only on a confirmed update", { skip: REPO_ONLY_SKIP }, async (t) => {
    const box = makeBox(t);
    seed(box.dir, box);
    const orphan = join(box.dir, "client-gone.js");
    writeFileSync(orphan, "left behind\n", "utf8");
    // --prune alone is a usage error, and nothing is deleted.
    assert.equal((await run(["--prune"], {}, box.options)).code, 2);
    assert.equal(box.removed.length, 0);
    // A confirmed update without --prune reports the orphan but keeps it.
    const kept = await run(["--yes"], {}, box.options);
    assert.equal(kept.code, 0, `${kept.out}\n${kept.err}`);
    assert.match(kept.out, /orphan golden/);
    assert.equal(box.removed.length, 0);
    assert.ok(existsSync(orphan));
    // With --prune it goes away.
    const pruned = await run(["--yes", "--prune"], {}, box.options);
    assert.equal(pruned.code, 0, `${pruned.out}\n${pruned.err}`);
    assert.deepEqual(box.removed, [orphan]);
    assert.ok(!existsSync(orphan));
});

// ---------------------------------------------------------------- the CLI ----

test("the CLI refuses to write without confirmation and leaves the real pins alone", { skip: REPO_ONLY_SKIP }, () => {
    const before = hashPins();
    const res = spawnSync(process.execPath, [SCRIPT], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
    assert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stderr, /refusing to write goldens/i);
    assert.equal(hashPins(), before);
});

test("npm run goldens:check is green on this checkout", { skip: REPO_ONLY_SKIP }, () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--check"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /goldens match the renderer/);
});

test("the legacy regen-golden command is guarded by the same confirmation", { skip: REPO_ONLY_SKIP }, () => {
    const before = hashPins();
    const res = spawnSync(process.execPath, [ALIAS], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000 });
    assert.equal(res.status, 1, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout + res.stderr, /deprecated/i);
    assert.match(res.stdout + res.stderr, /refusing to write goldens/i);
    assert.equal(hashPins(), before);
});

// ---------------------------------------------------------- end to end ----

test(
    "drift keeps the golden suite red; only a confirmed update repairs it",
    { skip: REPO_ONLY_SKIP, timeout: 180_000 },
    async (t) => {
        const root = mkdtempSync(join(tmpdir(), "goldens-e2e-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        const testDir = join(root, "model-router", "test");
        const scripts = join(root, "scripts");
        mkdirSync(scripts, { recursive: true });
        cpSync(join(REPO_ROOT, "model-router", "renderer"), join(root, "model-router", "renderer"), { recursive: true });
        cpSync(GOLDEN_DIR, join(testDir, "__golden__"), { recursive: true });
        cpSync(join(HERE, "fixtures"), join(testDir, "fixtures"), { recursive: true });
        cpSync(join(HERE, "renderer-golden.test.mjs"), join(testDir, "renderer-golden.test.mjs"));
        cpSync(SCRIPT, join(scripts, "update-goldens.mjs"));
        cpSync(ALIAS, join(scripts, "regen-golden.mjs"));

        const suite = join(testDir, "renderer-golden.test.mjs");
        const target = join(testDir, "__golden__", "client-routing.js");
        const script = join(scripts, "update-goldens.mjs");
        const original = readFileSync(target, "utf8");
        const suiteRun = () => {
            const res = spawnSync(process.execPath, ["--test", suite], {
                cwd: root, encoding: "utf8", timeout: 180_000, env: childEnv(),
            });
            return { status: res.status, out: `${res.stdout}\n${res.stderr}` };
        };

        // The copy must really run the golden tests, otherwise every assertion
        // below would pass vacuously.
        const baseline = suiteRun();
        assert.match(baseline.out, /byte-identical/, "the copied suite ran no golden test");
        assert.equal(baseline.status, 0, baseline.out);

        // A stale pin is a red build, exactly as before issue #261.
        const mutated = `${original}\n// accidental renderer change\n`;
        writeFileSync(target, mutated, "utf8");
        const red = suiteRun();
        assert.equal(red.status, 1, `npm test must fail on golden drift, never auto-heal\n${red.out}`);
        assert.match(red.out, /client-routing\.js/);

        // Running the tool without the flag does not hide the failure.
        const unconfirmed = spawnSync(process.execPath, [script], {
            cwd: root, encoding: "utf8", timeout: 180_000, env: childEnv(),
        });
        assert.equal(unconfirmed.status, 1, `${unconfirmed.stdout}\n${unconfirmed.stderr}`);
        assert.equal(readFileSync(target, "utf8"), mutated, "an unconfirmed run must not rewrite the pin");
        assert.equal(suiteRun().status, 1);

        // The documented recovery: one confirmed run, then green again.
        const confirmed = spawnSync(process.execPath, [script, "--yes"], {
            cwd: root, encoding: "utf8", timeout: 180_000, env: childEnv(),
        });
        assert.equal(confirmed.status, 0, `${confirmed.stdout}\n${confirmed.stderr}`);
        assert.notEqual(readFileSync(target, "utf8"), mutated);
        assert.equal(suiteRun().status, 0);
    }
);

#!/usr/bin/env node
// Issue #261: controlled regeneration of the golden pins under
// model-router/test/__golden__.
//
// The goldens are deliberately fixed: `npm test` compares the renderer output
// byte-for-byte against them, so any drift is a red build. Refreshing them must
// therefore be an explicit, reviewable human action — never something CI or a
// stray `npm test` can do on its own. This script is the single guarded entry
// point for that action:
//
//   node scripts/update-goldens.mjs --check     # verify only, never writes (CI gate)
//   node scripts/update-goldens.mjs --dry-run   # show the diff that would be applied
//   node scripts/update-goldens.mjs --yes       # write the goldens
//   UPDATE_GOLDENS=1 node scripts/update-goldens.mjs   # same, via env (for local tooling)
//
// Without --yes (or UPDATE_GOLDENS=1) an update **fails** with exit code 1 and
// writes nothing. `--check` fails with exit code 1 when the goldens are stale,
// so CI catches drift without ever being able to auto-write it.
//
// Exit codes: 0 ok · 1 refused (no confirmation) or drift detected · 2 usage error.

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GOLDEN_DIR = join(REPO_ROOT, "model-router", "test", "__golden__");
export const FIXTURE_MODULE = "model-router/test/fixtures/renderer-state.mjs";

/** Flags that explicitly authorize a write. */
export const CONFIRM_FLAGS = ["--yes", "-y"];
/** Environment variable that explicitly authorizes a write. */
export const CONFIRM_ENV = "UPDATE_GOLDENS";
/** Values of UPDATE_GOLDENS that count as confirmation. */
export const TRUTHY_ENV_VALUES = ["1", "true", "yes"];

// The whole-document pin plus one pin per renderer module. Must stay in sync
// with RENDERER_MODULE_GOLDENS in model-router/test/renderer-golden.test.mjs:
// that file owns the assertions, this registry owns the writes, and
// model-router/test/goldens-update-script.test.mjs fails when they diverge.
export const GOLDENS = [
    { file: "renderer.html", module: "model-router/renderer/index.mjs", export: "renderHtml", document: true },
    { file: "styles.css", module: "model-router/renderer/styles.mjs", export: "STYLES" },
    { file: "body.html", module: "model-router/renderer/body.mjs", export: "BODY" },
    { file: "client-core.js", module: "model-router/renderer/client-core.mjs", export: "CLIENT_CORE" },
    { file: "client-routing.js", module: "model-router/renderer/client-routing.mjs", export: "CLIENT_ROUTING" },
    { file: "client-routers.js", module: "model-router/renderer/client-routers.mjs", export: "CLIENT_ROUTERS" },
    { file: "client-routers-core.js", module: "model-router/renderer/client-routers-core.mjs", export: "CLIENT_ROUTERS_CORE" },
    { file: "client-catalog.js", module: "model-router/renderer/client-catalog.mjs", export: "CLIENT_CATALOG" },
    { file: "client-bench.js", module: "model-router/renderer/client-bench.mjs", export: "CLIENT_BENCH" },
    { file: "client-scene.js", module: "model-router/renderer/client-scene.mjs", export: "CLIENT_SCENE" },
    { file: "client-scene-render.js", module: "model-router/renderer/client-scene-render.mjs", export: "CLIENT_SCENE_RENDER" },
    { file: "client-guide.js", module: "model-router/renderer/client-guide.mjs", export: "CLIENT_GUIDE" },
    { file: "client-actions.js", module: "model-router/renderer/client-actions.mjs", export: "CLIENT_ACTIONS" },
    { file: "client-modal.js", module: "model-router/renderer/client-modal.mjs", export: "CLIENT_MODAL" },
    { file: "client-sse.js", module: "model-router/renderer/client-sse.mjs", export: "CLIENT_SSE" },
    // Issue #920: on-demand panel chunks (served at /panels/health.js and
    // /panels/history.js when the Routers tab activates).
    { file: "client-health.js", module: "model-router/renderer/client-health.mjs", export: "CLIENT_HEALTH" },
    { file: "client-history.js", module: "model-router/renderer/client-history.mjs", export: "CLIENT_HISTORY" },
    // Issue #943: the «Comparar modelos» chunk (/panels/compare.js).
    { file: "client-compare.js", module: "model-router/renderer/client-compare.mjs", export: "CLIENT_COMPARE" },
    // Issue #963 (round 2): the Bench panel renderers chunk (/panels/bench-panel.js).
    { file: "client-bench-panel.js", module: "model-router/renderer/client-bench-panel.mjs", export: "CLIENT_BENCH_PANEL" },
];

const MODES = ["update", "check", "dry-run"];

export const USAGE = `usage: node scripts/update-goldens.mjs [--check | --dry-run | --yes] [--prune]

Controlled regeneration of the golden pins in model-router/test/__golden__.

  --check      Compare the goldens with the current renderer output and fail
               (exit 1) on drift. Never writes; this is what CI runs.
  --dry-run    Report what an update would change, without writing (exit 0).
  --yes, -y    Confirm the write. Required for an update; without it (and
               without ${CONFIRM_ENV}=1) the script refuses and exits 1.
  --prune      With a confirmed update, also delete golden files that no
               longer belong to any pinned module. Reported without it.
  --help, -h   Show this text.

Env: ${CONFIRM_ENV}=1|true|yes is equivalent to --yes.
`;

/**
 * Parse CLI arguments. Returns { mode, confirm, prune, help, errors }.
 * `errors` is a list of usage problems; mode defaults to "update".
 */
export function parseArgs(argv) {
    const state = { mode: "update", confirm: false, prune: false, help: false, errors: [] };
    const seenModes = [];
    for (const arg of argv) {
        if (arg === "--help" || arg === "-h") {
            state.help = true;
        } else if (CONFIRM_FLAGS.includes(arg)) {
            state.confirm = true;
            seenModes.push("update");
        } else if (arg === "--check") {
            seenModes.push("check");
        } else if (arg === "--dry-run") {
            seenModes.push("dry-run");
        } else if (arg === "--prune") {
            state.prune = true;
        } else if (arg.startsWith("-")) {
            state.errors.push(`unknown option: ${arg}`);
        } else {
            state.errors.push(`unexpected argument: ${arg}`);
        }
    }
    if (state.errors.length > 0) return state;
    if (seenModes.length > 1) {
        state.errors.push(`mode flags conflict (${seenModes.join(", ")}); pick one of ${MODES.join(" | ")}`);
        return state;
    }
    if (state.prune && seenModes[0] !== "update" && !state.confirm) {
        state.errors.push("--prune only applies to a confirmed update (combine it with --yes)");
    }
    if (seenModes.length === 1) state.mode = seenModes[0];
    return state;
}

/** True when the caller explicitly authorized a write (flag or environment). */
export function isConfirmed({ confirm = false, env = {} } = {}) {
    if (confirm) return true;
    return TRUTHY_ENV_VALUES.includes(String(env?.[CONFIRM_ENV] ?? "").trim().toLowerCase());
}

async function defaultLoad(modulePath) {
    return import(pathToFileURL(resolve(REPO_ROOT, modulePath)).href);
}

/**
 * Render the current content of every pinned golden. Throws when a module
 * exports nothing usable, so an empty write can never replace a real pin.
 */
export async function buildGoldens({ load = defaultLoad } = {}) {
    const entries = [];
    for (const { file, module: modulePath, export: exportName, document: isDocument } of GOLDENS) {
        const mod = await load(modulePath);
        let content;
        if (isDocument) {
            const fixtureMod = await load(FIXTURE_MODULE);
            if (typeof fixtureMod?.FIXTURE !== "object" || fixtureMod.FIXTURE === null) {
                throw new Error(`${FIXTURE_MODULE} does not export a FIXTURE object`);
            }
            content = mod[exportName](fixtureMod.FIXTURE);
        } else {
            content = mod[exportName];
        }
        if (typeof content !== "string" || content.length === 0) {
            throw new Error(`${modulePath} exports no usable ${exportName} string`);
        }
        entries.push({ file, content });
    }
    return entries;
}

/**
 * Compare rendered goldens against the files on disk.
 * Returns { entries: [{file, status, before, after}], orphans: string[] }.
 * status is "unchanged" | "updated" | "created". Line endings are normalized
 * for the comparison only (a Windows checkout could carry CRLF); the bytes that
 * get written below are always the exact renderer output.
 */
export function diffGoldens(entries, goldenDir = GOLDEN_DIR, { listDir = (dir) => readdirSync(dir) } = {}) {
    const pinned = new Set(entries.map((entry) => entry.file));
    const compared = entries.map(({ file, content }) => {
        const path = join(goldenDir, file);
        const exists = existsSync(path);
        const before = exists ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : null;
        return {
            file,
            status: !exists ? "created" : before === content ? "unchanged" : "updated",
            before: before === null ? 0 : Buffer.byteLength(before, "utf8"),
            after: Buffer.byteLength(content, "utf8"),
            content,
        };
    });
    let present = [];
    if (existsSync(goldenDir)) {
        present = listDir(goldenDir).filter((name) => !name.startsWith("."));
    }
    return { entries: compared, orphans: present.filter((name) => !pinned.has(name)).sort() };
}

function reportDiff({ entries, orphans }, { prefix }) {
    const changed = entries.filter((entry) => entry.status !== "unchanged");
    for (const entry of changed) {
        console.log(`${prefix} ${entry.file}: ${entry.before} → ${entry.after} bytes (${entry.status})`);
    }
    if (changed.length === 0) console.log(`${prefix} no golden changed: the pins match the current renderer`);
    for (const name of orphans) {
        console.log(`${prefix} orphan golden: ${name} (no pinned module writes it)`);
    }
    return changed;
}

/**
 * Script body, injectable for tests. Returns the process exit code.
 */
export async function main({
    argv = [],
    env = {},
    goldenDir = GOLDEN_DIR,
    load = defaultLoad,
    write = (path, content) => writeFileSync(path, content, "utf8"),
    remove = (path) => rmSync(path, { force: true }),
} = {}) {
    const parsed = parseArgs(argv);
    if (parsed.help) {
        console.log(USAGE);
        return 0;
    }
    if (parsed.errors.length > 0) {
        console.error(`update-goldens: ${parsed.errors.join("; ")}`);
        console.error(USAGE);
        return 2;
    }

    if (parsed.mode === "update" && !isConfirmed({ confirm: parsed.confirm, env })) {
        console.error(
            `update-goldens: refusing to write goldens without explicit confirmation.\n` +
                `  Pass ${CONFIRM_FLAGS[0]} (or set ${CONFIRM_ENV}=1) to regenerate\n` +
                `  model-router/test/__golden__, or run with --check to verify the pins instead.\n` +
                `  CI must use --check: goldens only change in a reviewed commit.`
        );
        return 1;
    }

    const entries = await buildGoldens({ load });
    const result = diffGoldens(entries, goldenDir);
    const changed = reportDiff(result, { prefix: `update-goldens[${parsed.mode}]:` });

    if (parsed.mode === "check") {
        if (changed.length > 0 || result.orphans.length > 0) {
            console.error(
                `update-goldens: golden drift detected ` +
                    `(${changed.length} changed, ${result.orphans.length} orphan). ` +
                    `Regenerate locally with \`npm run goldens:update -- --yes\` and commit the result.`
            );
            return 1;
        }
        console.log(`update-goldens: OK — ${result.entries.length} goldens match the renderer`);
        return 0;
    }

    if (parsed.mode === "dry-run") {
        console.log(
            `update-goldens[dry-run]: ${changed.length} of ${result.entries.length} goldens would change; nothing written`
        );
        return 0;
    }

    for (const entry of changed) {
        write(join(goldenDir, entry.file), entry.content);
    }
    if (result.orphans.length > 0) {
        if (parsed.prune) {
            for (const name of result.orphans) remove(join(goldenDir, name));
        } else {
            console.log(
                `update-goldens: leaving ${result.orphans.length} orphan golden(s) in place; ` +
                    `pass --prune to delete them`
            );
        }
    }

    // Re-read what we just wrote: a golden that does not match the renderer
    // byte-for-byte after the write would make the suite red on the next run.
    const verify = diffGoldens(entries, goldenDir);
    const remaining = verify.entries.filter((entry) => entry.status !== "unchanged");
    if (remaining.length > 0) {
        console.error(`update-goldens: verification failed, still stale: ${remaining.map((e) => e.file).join(", ")}`);
        return 1;
    }

    console.log(
        `update-goldens: wrote ${changed.length} golden(s), verified ${verify.entries.length}/${result.entries.length} ` +
            `against the current renderer`
    );
    console.log("update-goldens: review with `git diff -- model-router/test/__golden__` and commit with the renderer change");
    return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
    try {
        const code = await main({ argv: process.argv.slice(2), env: process.env });
        if (code !== 0) process.exitCode = code;
    } catch (error) {
        console.error(`update-goldens: ${error?.message ?? error}`);
        process.exitCode = 1;
    }
}

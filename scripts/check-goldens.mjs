#!/usr/bin/env node
// Issue #922: byte-exact CI guard against stale renderer golden pins.
//
// `npm run goldens:check` (issue #261) compares the renderer output with the
// committed pins in place, normalizing CRLF so a Windows checkout cannot
// produce false drift. This guard is deliberately stricter: it regenerates
// every pinned golden into a throwaway temp dir and compares the rendered
// bytes byte-for-byte against the committed files, and it also fails on
// orphan pins no module writes anymore. The pin registry and the renderer
// loading are reused from scripts/update-goldens.mjs, so there is a single
// source of truth for what a golden is.
//
// Read-only with respect to the repo: the temp dir is always removed, and no
// code path here ever writes to model-router/test/__golden__.
//
//   node scripts/check-goldens.mjs            # verify the committed pins
//   node scripts/check-goldens.mjs --help     # usage
//
// Exit codes (#275 convention): 0 in sync · 1 drift (stale, missing or
// orphan pin) · 2 usage error.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildGoldens, GOLDEN_DIR, GOLDENS } from "./update-goldens.mjs";

export const USAGE = `usage: node scripts/check-goldens.mjs [--help]

Regenerate every golden pin in model-router/test/__golden__ into a throwaway
temp dir and compare byte-for-byte with the committed files (issue #922).
Never writes to the repo. Exits 1 on drift (stale, missing or orphan pin);
regenerate locally with \`npm run goldens:update -- --yes\` and commit the result.
`;

/**
 * Parse CLI arguments. Returns { help, errors }; this guard takes no mode
 * flags — verification is the only thing it can do.
 */
export function parseArgs(argv) {
    const state = { help: false, errors: [] };
    for (const arg of argv) {
        if (arg === "--help" || arg === "-h") {
            state.help = true;
        } else {
            state.errors.push(`unexpected argument: ${arg}`);
        }
    }
    return state;
}

/**
 * Render every pinned golden, write the rendered output into a fresh temp dir
 * and compare the bytes against the committed pins in `goldenDir`.
 * Returns { results: [{ file, status }], orphans: string[] } where status is
 * "ok" | "differs" | "missing". The temp dir is always removed.
 */
export async function checkGoldens({ goldenDir = GOLDEN_DIR, tmpParent = tmpdir(), load } = {}) {
    const entries = await buildGoldens({ load });
    const tmp = mkdtempSync(join(tmpParent, "check-goldens-"));
    try {
        for (const { file, content } of entries) {
            writeFileSync(join(tmp, file), content, "utf8");
        }
        const results = entries.map(({ file }) => {
            const committed = join(goldenDir, file);
            if (!existsSync(committed)) return { file, status: "missing" };
            const same = readFileSync(committed).equals(readFileSync(join(tmp, file)));
            return { file, status: same ? "ok" : "differs" };
        });
        const pinned = new Set(GOLDENS.map((entry) => entry.file));
        const present = existsSync(goldenDir) ? readdirSync(goldenDir).filter((name) => !name.startsWith(".")) : [];
        return { results, orphans: present.filter((name) => !pinned.has(name)).sort() };
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

/**
 * Script body, injectable for tests. Returns the process exit code.
 */
export async function main({ argv = [], ...options } = {}) {
    const parsed = parseArgs(argv);
    if (parsed.help) {
        console.log(USAGE);
        return 0;
    }
    if (parsed.errors.length > 0) {
        console.error(`check-goldens: ${parsed.errors.join("; ")}`);
        console.error(USAGE);
        return 2;
    }

    const { results, orphans } = await checkGoldens(options);
    const stale = results.filter((entry) => entry.status !== "ok");
    for (const entry of stale) {
        console.error(`check-goldens: ${entry.file}: ${entry.status}`);
    }
    for (const name of orphans) {
        console.error(`check-goldens: orphan: ${name} (no pinned module writes it)`);
    }
    if (stale.length > 0 || orphans.length > 0) {
        console.error(
            `check-goldens: stale goldens detected ` +
                `(${stale.length} stale/missing, ${orphans.length} orphan). ` +
                "Regenerate locally with `npm run goldens:update -- --yes` and commit the result."
        );
        return 1;
    }
    console.log(`check-goldens: OK — ${results.length} goldens match the renderer byte-for-byte`);
    return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
    try {
        const code = await main({ argv: process.argv.slice(2) });
        if (code !== 0) process.exitCode = code;
    } catch (error) {
        console.error(`check-goldens: ${error?.message ?? error}`);
        process.exitCode = 1;
    }
}

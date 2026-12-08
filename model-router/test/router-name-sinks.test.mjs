// Issue #710: static guard for router-name path construction.
//
// Every production call site that builds a filesystem path out of a router
// NAME (join(ROUTERS_DIR, `${name}.json`)) must prove the name passed through
// isSafeRouterName (routing/routers.mjs: shape + reserved list, issues
// #162/#402) or derives it from a normalizeRouterDoc-validated document
// (routing-core.mjs, which validates names itself). Behavioural coverage lives
// in is-safe-router-name.test.mjs, router-name-fuzz.test.mjs and
// rename-marker-atomic.test.mjs; this gate is the structural net: a NEW
// name→path sink added without a guard fails here even if no existing test
// exercises it.
//
// Method (same style as renderer-xss-sinks.test.mjs): scan the raw source of
// model-router/** (test/ and renderer/ excluded) for single-line
// join(ROUTERS_[BAK_]DIR, `${expr}…`) sinks and require a guard for `expr`:
//   1. isSafeRouterName(<expr>) appears somewhere in the same file (guards may
//      live in a sibling function of the same module — e.g. the marker
//      validation of rename-journal.mjs), or
//   2. <expr> ends in `.name` and the file routes documents through
//      normalizeRouterDoc.
// Paths fed by directory enumeration (readdir / readRouterFiles results, plain
// variables such as `file` or `entry.name`) cannot escape ROUTERS_DIR by
// construction — readdir yields bare names with no separators — and do not
// match the template-literal sink pattern. A name→path sink written WITHOUT a
// template literal must either be guarded or listed in DOCUMENTED_EXCEPTIONS
// with a reason, exactly like the anti-XSS scan.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, sep } from "node:path";

const repoRoot = join(dirname(dirname(fileURLToPath(import.meta.url))), "..");
const scanRoot = join(repoRoot, "model-router");

/** Directories never scanned: tests exercise the guards behaviourally, and the
 *  renderer never touches ROUTERS_DIR. */
const SKIP_DIRS = new Set(["test", "renderer", "node_modules"]);

/** Single-line sink: join(ROUTERS_DIR|ROUTERS_BAK_DIR, `${expr}…`). The
 *  capture group is the interpolated expression (the router name or its source). */
const SINK = /join\(\s*ROUTERS_(?:BAK_)?DIR\s*,\s*`\$\{([^}]+)\}/;

/**
 * Documented exceptions: sinks intentionally built without a local
 * isSafeRouterName guard. Empty is the expected state. Each entry excuses only
 * the exact file + sink expression it declares:
 *
 *   { file: "model-router/x.mjs", expr: "name", reason: "…" }
 *
 * `file` is repo-relative with forward slashes.
 */
const DOCUMENTED_EXCEPTIONS = [];

/** Recursively collect .mjs/.js production files under `dir`. */
async function collectSourceFiles(dir) {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...(await collectSourceFiles(full)));
        } else if (entry.name.endsWith(".mjs") || entry.name.endsWith(".js")) {
            out.push(full);
        }
    }
    return out;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Guard verdict for one sink expression inside one file's content. */
function isGuarded(expr, content) {
    const name = expr.trim();
    // Simple uppercase constants (e.g. LEVEL_PREFIX, RENAME_MARKER) — compile-time
    // literals, not user-supplied names.
    if (/^[A-Z_]+$/.test(name)) return true;
    // Compound template expression (e.g. `${LEVEL_PREFIX}${id}`): the name variable
    // is the last interpolated segment, recurse on it.
    const last = /(?:^|[^$])\$\{([^}]+)\}$/.exec(name);
    if (last) return isGuarded(last[1], content);
    // 1. direct isSafeRouterName(<expr>) guard anywhere in the module
    //    (matches both `isSafeRouterName(x)` and `!isSafeRouterName(x)`).
    if (new RegExp(`isSafeRouterName\\s*\\(\\s*${escapeRegExp(name)}\\s*\\)`).test(content)) return true;
    // 2. `<doc>.name` sourced from a normalizeRouterDoc-validated document.
    if (/\.\s*name\s*$/.test(name) && content.includes("normalizeRouterDoc(")) return true;
    return false;
}

/**
 * Scan [{ relPath, content }] for unguarded name→path sinks. Returns violation
 * strings "relPath:line: sink — trimmed line".
 */
function findUnguardedSinks(files, exceptions = DOCUMENTED_EXCEPTIONS) {
    const violations = [];
    let sinkCount = 0;
    for (const { relPath, content } of files) {
        content.split(/\r?\n/).forEach((line, index) => {
            const match = SINK.exec(line);
            if (!match) return;
            sinkCount += 1;
            const expr = match[1];
            if (isGuarded(expr, content)) return;
            const excused = exceptions.some((e) => e.file === relPath && e.expr.trim() === expr.trim());
            if (!excused) violations.push(`${relPath}:${index + 1}: ${expr.trim()} — ${line.trim()}`);
        });
    }
    return { violations, sinkCount };
}

test("every name→path sink in production sources is guarded by isSafeRouterName (#710)", async () => {
    const files = await collectSourceFiles(scanRoot);
    assert.ok(files.length > 10, "the scanner must actually find production sources");
    const scanned = [];
    for (const full of files) {
        scanned.push({
            relPath: relative(repoRoot, full).split(sep).join("/"),
            content: await readFile(full, "utf8"),
        });
    }
    const { violations, sinkCount } = findUnguardedSinks(scanned);
    // Self-check: the sink pattern must still match the known call sites, or a
    // refactor (line wraps, renames) silently disarmed this gate.
    assert.ok(sinkCount >= 9, `expected the known router-name sinks (>=9), found ${sinkCount} — the SINK pattern may be stale`);
    assert.deepEqual(violations, [], `unguarded router-name path sinks:\n${violations.join("\n")}`);
});

test("the known guarded sinks are all detected (scanner sanity, #710)", async () => {
    const files = await collectSourceFiles(scanRoot);
    const scanned = [];
    for (const full of files) {
        scanned.push({
            relPath: relative(repoRoot, full).split(sep).join("/"),
            content: await readFile(full, "utf8"),
        });
    }
    const byFile = new Map(scanned.map((f) => [f.relPath, f.content]));
    // Each of these files builds paths from router names; the gate must see them.
    for (const rel of [
        "model-router/routing-persistence.mjs",
        "model-router/persistence/rename-journal.mjs",
        "model-router/persistence/undo-commands.mjs",
        "model-router/server/profiles.mjs",
    ]) {
        const content = byFile.get(rel);
        assert.ok(content, `${rel} must be scanned`);
        const sinks = content.split(/\r?\n/).filter((line) => SINK.test(line));
        assert.ok(sinks.length >= 1, `${rel} must contain at least one name→path sink`);
        for (const line of sinks) {
            const expr = SINK.exec(line)[1];
            assert.ok(isGuarded(expr, content), `${rel}: sink ${expr.trim()} lost its guard`);
        }
    }
});

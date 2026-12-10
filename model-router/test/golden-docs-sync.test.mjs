// Guard (issue #960): docs/golden-files.md must enumerate exactly the golden
// files the builder emits under model-router/test/__golden__ — no chunk may
// appear (or disappear) without the documentation table moving with it.
//
// The registry <-> __golden__ directory sync is already pinned by
// goldens-update-script.test.mjs ("the registry writes exactly the files that
// exist in __golden__"). This test closes the remaining gap: the doc table vs
// the real files. Same pattern as the other docs guards (it reads the doc and
// the filesystem, never writes), and it skips the registry cross-check in an
// installed copy because install.ps1 ships model-router/ but not scripts/.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const GOLDEN_DIR = join(HERE, "__golden__");
const DOC_PATH = join(REPO_ROOT, "docs", "golden-files.md");
const UPDATE_SCRIPT = join(REPO_ROOT, "scripts", "update-goldens.mjs");

const REPO_ONLY_SKIP = existsSync(UPDATE_SCRIPT)
    ? false
    : "installed copy: scripts/ is not part of the install";

/** Header row that marks the golden-file table in docs/golden-files.md. */
const TABLE_HEADER = "| Golden file | Source module | Export |";

/**
 * Extract the golden-file rows from the doc: only the table introduced by
 * TABLE_HEADER, rows shaped "| `file` | `module` | `EXPORT` |".
 */
export function documentedGoldens(docText) {
    const lines = docText.replace(/\r\n/g, "\n").split("\n");
    const start = lines.findIndex((line) => line.trim() === TABLE_HEADER);
    assert.ok(start !== -1, "docs/golden-files.md no longer contains the golden-file table header");
    const rows = [];
    // No trailing anchor: the renderer.html row annotates its export cell
    // (`renderHtml(FIXTURE)` plus a parenthetical), the rest are bare.
    const rowRe = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`/;
    for (let i = start + 2; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.startsWith("|")) break; // end of the table
        const match = line.match(rowRe);
        assert.ok(match, `docs/golden-files.md: malformed golden-file table row: ${line}`);
        rows.push({ file: match[1], module: match[2], export: match[3] });
    }
    return rows;
}

/**
 * Pure drift report between the documented rows and the golden file names that
 * actually exist. Returns problem strings ([] when both sides agree).
 */
export function goldenDocDrift(docRows, actualFiles) {
    const documented = new Set(docRows.map((row) => row.file));
    const actual = new Set(actualFiles);
    const problems = [];
    for (const file of [...actual].sort()) {
        if (!documented.has(file)) {
            problems.push(
                `${file} exists in __golden__ but is not listed in the docs/golden-files.md ` +
                "table (issue #960): document the new chunk or remove the golden."
            );
        }
    }
    for (const file of [...documented].sort()) {
        if (!actual.has(file)) {
            problems.push(
                `${file} is listed in the docs/golden-files.md table but no such golden ` +
                "file exists (issue #960): regenerate or prune the pins and update the doc."
            );
        }
    }
    return problems;
}

test("docs/golden-files.md lists exactly the golden files that exist", () => {
    const doc = readFileSync(DOC_PATH, "utf8");
    const rows = documentedGoldens(doc);
    const actual = readdirSync(GOLDEN_DIR);
    assert.deepEqual(goldenDocDrift(rows, actual), []);
});

test("the doc table mentions the current renderer chunks", () => {
    const doc = readFileSync(DOC_PATH, "utf8");
    const files = documentedGoldens(doc).map((row) => row.file);
    for (const expected of ["client-compare.js", "client-health.js", "client-history.js"]) {
        assert.ok(files.includes(expected), `${expected} missing from the docs/golden-files.md table`);
    }
});

test("the documented rows match the pin registry (file, module, export)", { skip: REPO_ONLY_SKIP }, async () => {
    const { GOLDENS } = await import("../../scripts/update-goldens.mjs");
    const doc = readFileSync(DOC_PATH, "utf8");
    const rows = documentedGoldens(doc);
    const byFile = new Map(GOLDENS.map((entry) => [entry.file, entry]));
    assert.equal(rows.length, byFile.size, "doc table and GOLDENS registry disagree on the number of goldens");
    for (const row of rows) {
        const entry = byFile.get(row.file);
        assert.ok(entry, `${row.file} is documented but not in the GOLDENS registry`);
        assert.equal(row.module, entry.module, `${row.file} documents the wrong source module`);
        // The document row annotates the export with its fixture argument
        // ("renderHtml(FIXTURE)"); every other row pins the bare export.
        assert.ok(
            row.export === entry.export || (entry.document && row.export.startsWith(`${entry.export}(`)),
            `${row.file} documents the wrong export`
        );
        assert.ok(existsSync(join(REPO_ROOT, entry.module)), `${entry.module} does not exist`);
    }
});

test("the drift detector fails on an undocumented chunk and on a phantom row", () => {
    const rows = [
        { file: "client-core.js", module: "model-router/renderer/client-core.mjs", export: "CLIENT_CORE" },
    ];
    const problems = goldenDocDrift(rows, ["client-core.js", "client-health.js"]);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /client-health\.js/);
    assert.match(problems[0], /#960/);
    // A row documented for a golden that no longer exists is drift too.
    const phantom = goldenDocDrift(
        [...rows, { file: "client-gone.js", module: "model-router/renderer/client-gone.mjs", export: "CLIENT_GONE" }],
        ["client-core.js"]
    );
    assert.equal(phantom.length, 1);
    assert.match(phantom[0], /client-gone\.js/);
});

// Issue #965: body-strings.mjs was split into per-panel sibling modules and
// kept as a compatible re-export facade. These tests pin the split shape:
// every facade export must come from exactly one panel module and return the
// same HTML (no content drift, no duplicated sources).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as strings from "../renderer/body-strings.mjs";
import * as chrome from "../renderer/body-strings-chrome.mjs";
import * as routing from "../renderer/body-strings-routing.mjs";
import * as routers from "../renderer/body-strings-routers.mjs";
import * as catalog from "../renderer/body-strings-catalog.mjs";
import * as bench from "../renderer/body-strings-bench.mjs";
import * as scene from "../renderer/body-strings-scene.mjs";
import * as guide from "../renderer/body-strings-guide.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const PANEL_MODULES = {
    "body-strings-chrome.mjs": chrome,
    "body-strings-routing.mjs": routing,
    "body-strings-routers.mjs": routers,
    "body-strings-catalog.mjs": catalog,
    "body-strings-bench.mjs": bench,
    "body-strings-scene.mjs": scene,
    "body-strings-guide.mjs": guide,
};

test("body-strings: la fachada re-exporta los 9 exports de los módulos por panel", () => {
    const facadeNames = Object.keys(strings).sort();
    const moduleNames = Object.values(PANEL_MODULES)
        .flatMap((mod) => Object.keys(mod))
        .sort();
    assert.deepEqual(facadeNames, moduleNames);
    assert.equal(facadeNames.length, 9);
});

test("body-strings: cada export de la fachada delega en su módulo de panel", () => {
    for (const [file, mod] of Object.entries(PANEL_MODULES)) {
        const source = readFileSync(join(here, "..", "renderer", "body-strings.mjs"), "utf8");
        assert.ok(source.includes(`./${file}`), `facade re-exports ${file}`);
        for (const name of Object.keys(mod)) {
            assert.equal(strings[name], mod[name], `${name}: facade delegates to ${file}`);
            assert.equal(strings[name](), mod[name](), `${name}: identical HTML output`);
        }
    }
});

test("body-strings: ningún export vive duplicado en dos módulos de panel", () => {
    const seen = new Map();
    for (const [file, mod] of Object.entries(PANEL_MODULES)) {
        for (const name of Object.keys(mod)) {
            assert.ok(!seen.has(name), `${name} defined in both ${seen.get(name)} and ${file}`);
            seen.set(name, file);
        }
    }
});

test("body-strings: body-strings.mjs queda como fachada delgada (< 30 líneas)", () => {
    const lines = readFileSync(join(here, "..", "renderer", "body-strings.mjs"), "utf8").split("\n").length;
    assert.ok(lines < 30, `facade has ${lines} lines`);
});

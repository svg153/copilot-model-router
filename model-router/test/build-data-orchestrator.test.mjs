// Issue #446: guard the orchestrator interface of the split build pipeline.
//
// scripts/build-data.mjs was divided into scripts/build-data/*.mjs steps with
// the orchestrator kept thin. Other files depend on the orchestrator's public
// interface (`import { fetchJson } from "../../scripts/build-data.mjs"`, etc.),
// so these tests pin the exports and verify every step module loads cleanly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const SCRIPT = join(REPO_ROOT, "scripts", "build-data.mjs");
const BUILD_DATA_DIR = join(REPO_ROOT, "scripts", "build-data");

// install.ps1 copies model-router/ without scripts/; skip in installed copies.
const REPO_ONLY_SKIP = existsSync(SCRIPT)
    ? false
    : "installed copy: scripts/build-data.mjs is not present (repo-only test)";

test("orchestrator re-exports the public interface used by tests and consumers", { skip: REPO_ONLY_SKIP }, async () => {
    const mod = await import("../../scripts/build-data.mjs");
    for (const name of ["fetchJson", "isWithinDir", "resolveContained"]) {
        assert.equal(typeof mod[name], "function", `orchestrator must export ${name} as a function`);
    }
    // The pipeline must not run on plain import (issue #334 entry guard).
    assert.equal(mod.default, undefined, "orchestrator has no default export");
});

test("every build-data step module loads and exposes its expected exports", { skip: REPO_ONLY_SKIP }, async () => {
    const expected = {
        "./build-data/constants.mjs": ["SOURCE_URLS", "SOURCE_LICENSES", "JEINLEE_TABLES", "REASONMODEL_COLUMNS", "VENDOR_NAMES", "PROVIDER_VENDOR", "CURATED_OVERRIDES", "JEINLEE_BASE"],
        "./build-data/helpers.mjs": ["vendorFor", "canonicalVendor", "parseScore", "providerRank", "blendedCost", "tierForCost"],
        "./build-data/context.mjs": ["REPO_ROOT", "OUT_FILE", "sha256", "DOWNLOADS", "log", "manifestKey"],
        "./build-data/fetch.mjs": ["fetchJson", "collectBenchmarks", "collectModelsDev", "collectShowdown", "collectAll"],
        "./build-data/enrich.mjs": ["merge"],
        "./build-data/write.mjs": ["writeOutputs"],
        "./build-data/validate.mjs": ["verifyManifest"],
    };
    for (const [relPath, names] of Object.entries(expected)) {
        const fileName = relPath.replace("./build-data/", "");
        assert.ok(existsSync(join(BUILD_DATA_DIR, fileName)), `missing module ${relPath}`);
        const mod = await import(`../../scripts/build-data/${fileName}`);
        for (const name of names) {
            assert.ok(name in mod, `${relPath} must export ${name}`);
        }
    }
});

test("the split modules live under scripts/build-data/ and the orchestrator stays thin", { skip: REPO_ONLY_SKIP }, async () => {
    // A guard against the monolith creeping back: the orchestrator must delegate
    // to the step modules instead of re-embedding the pipeline.
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(SCRIPT, "utf8");
    assert.match(source, /from\s+["']\.\/build-data\/fetch\.mjs["']/, "orchestrator must import the fetch step");
    assert.match(source, /from\s+["']\.\/build-data\/enrich\.mjs["']/, "orchestrator must import the enrich step");
    assert.match(source, /from\s+["']\.\/build-data\/write\.mjs["']/, "orchestrator must import the write step");
    assert.match(source, /from\s+["']\.\/build-data\/validate\.mjs["']/, "orchestrator must import the validate step");
    // The collectors must not live in the orchestrator anymore.
    assert.doesNotMatch(source, /async function collectModelsDev/, "collectors must not live in the orchestrator");
    assert.doesNotMatch(source, /async function collectBenchmarks/, "collectors must not live in the orchestrator");
});

// Builds data/models-enriched.json from public, key-free sources.
//
// The canvas needs three kinds of fact about a model that the runtime's own
// catalog does not report: who makes it, what it costs, and how good it is at
// the tasks the subagents do. None of that is available from one place, and
// none of it is available from an API that needs a key, so this script joins
// three sources that are free and continuously maintained upstream:
//
//   1. models.dev/api.json              -> vendor, price, reasoning, effort, context
//   2. jeinlee1991/chinese-llm-benchmark -> real per-capability benchmark scores
//   3. verseles/showdown                 -> output speed and time-to-first-token
//
// Run it with `node scripts/build-data.mjs`. The GitHub workflow
// .github/workflows/refresh-data.yml runs it weekly and commits the result, so
// an installed extension can just download the snapshot instead of doing any of
// this itself.
//
// Issue #446: this file is now a thin orchestrator. The monolithic 824-line
// build script was split into responsibility-based steps under scripts/build-data/
// (constants, helpers, context, fetch, enrich, write, validate). This module
// imports each step, wires them together, and preserves the public interface
// that other files (tests, workflows, runtime) depend on.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Public interface: re-export the helpers that tests and other files import.
// These were originally defined inline in this file; now they live in the
// step modules but are re-exported here so the import path stays stable.
export { fetchJson } from "./build-data/fetch.mjs";
export { isWithinDir, resolveContained } from "./lib/path-contained.mjs";

// Step modules.
import { REPO_ROOT, OUT_FILE, log } from "./build-data/context.mjs";
import { collectAll } from "./build-data/fetch.mjs";
import { merge } from "./build-data/enrich.mjs";
import { writeOutputs } from "./build-data/write.mjs";
import { verifyManifest } from "./build-data/validate.mjs";
import { isWithinDir } from "./lib/path-contained.mjs";

async function main() {
    // Config gate: the build writes its snapshot/manifest/pin under the repo, so
    // the (possibly caller-supplied) output directory must stay inside REPO_ROOT.
    // Fail before any network I/O with a clear message and non-zero exit.
    if (!isWithinDir(REPO_ROOT, OUT_FILE)) {
        throw new Error(
            `MODEL_ROUTER_DATA_OUT must stay inside the repo root: "${process.env.MODEL_ROUTER_DATA_OUT}" ` +
                `resolves to ${OUT_FILE}`
        );
    }
    log("Collecting sources…");
    const results = await collectAll();

    const { models, aliases } = merge({
        modelsDev: results.modelsDev,
        showdown: results.showdown,
        benchmarks: results.benchmarks.index,
    });

    await writeOutputs({
        models,
        aliases,
        benchmarksFetched: results.benchmarks.fetched,
    });
}

// Issue #334: run only as the entry point so the guards above can be unit-
// tested via import without triggering a live build.
const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
    try {
        if (process.argv.includes("--verify")) {
            await verifyManifest();
        } else {
            await main();
        }
    } catch (error) {
        log(`ERROR ${error.message}`);
        process.exit(1);
    }
}

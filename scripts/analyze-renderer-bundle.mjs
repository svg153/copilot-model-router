#!/usr/bin/env node
// Issue #920 (extended by #942): renderer bundle analysis + regression gate.
//
// The canvas renderer has no bundler: the "bundle" is the inline <script>
// built in renderer/index.mjs by concatenating the eager client-*.mjs string
// modules. This script measures the byte size of that eager entry and of the
// on-demand panel chunks (renderer/client-health.mjs, renderer/client-history.mjs,
// renderer/client-guide.mjs since #942) so a PR can report the first-paint
// delta, and gates against regressions: the eager entry must never grow past
// the recorded baseline.
//
//   node scripts/analyze-renderer-bundle.mjs              # human-readable table
//   node scripts/analyze-renderer-bundle.mjs --json       # machine-readable
//   node scripts/analyze-renderer-bundle.mjs --gate       # fail if eager > baseline
//   node scripts/analyze-renderer-bundle.mjs --update-baseline  # record current eager size
//
// Exit codes: 0 ok · 1 gate failed · 2 usage/import error.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_FILE = join(REPO_ROOT, "scripts", "renderer-bundle.baseline.json");

// The eager entry, in the exact concatenation order of renderer/index.mjs.
// Issue #942: CLIENT_GUIDE left this list when the guide bucket moved to the
// on-demand /panels/guide.js chunk. Issue #963 (round 2): CLIENT_SCENE and the
// bench-panel renderers left it too (on-demand /panels/scene.js and
// /panels/bench-panel.js). Issue #981 (round 3): the saved-routers bucket left
// it too (on-demand /panels/routers.js).
const EAGER_MODULES = [
    { spec: "./model-router/renderer/catalog-view.mjs", exports: ["CLIENT_CORE", "CLIENT_CATALOG", "CLIENT_BENCH"] },
    { spec: "./model-router/renderer/routing-view.mjs", exports: ["CLIENT_ROUTING", "CLIENT_ACTIONS"] },
];

// On-demand panel chunks (issue #920, guide added by #942, compare by #943,
// scene + bench-panel by #963). Optional before the split lands, so a missing
// module is reported as 0 bytes instead of crashing the analysis.
const CHUNK_MODULES = [
    { name: "health", spec: "./model-router/renderer/client-health.mjs", export: "CLIENT_HEALTH" },
    { name: "history", spec: "./model-router/renderer/client-history.mjs", export: "CLIENT_HISTORY" },
    { name: "guide", spec: "./model-router/renderer/client-guide.mjs", export: "CLIENT_GUIDE" },
    // Issue #943: the «Comparar modelos» table moved to /panels/compare.js.
    { name: "compare", spec: "./model-router/renderer/client-compare.mjs", export: "CLIENT_COMPARE" },
    // Issue #963 (round 2): the 3D scene (three.js) moved to /panels/scene.js
    // and the Bench panel renderers to /panels/bench-panel.js.
    { name: "scene", spec: "./model-router/renderer/client-scene.mjs", export: "CLIENT_SCENE" },
    { name: "benchPanel", spec: "./model-router/renderer/client-bench-panel.mjs", export: "CLIENT_BENCH_PANEL" },
    // Issue #981 (round 3): the saved-routers tab (cards, editor, undo, bulk
    // export/import) moved to /panels/routers.js on Routers-tab activation.
    { name: "routers", spec: "./model-router/renderer/client-routers.mjs", export: "CLIENT_ROUTERS" },
];

async function measure() {
    const eager = [];
    for (const mod of EAGER_MODULES) {
        const loaded = await import(new URL(mod.spec, `file://${REPO_ROOT.replace(/\\/g, "/")}/`).href);
        for (const name of mod.exports) {
            eager.push({ name, bytes: Buffer.byteLength(loaded[name] ?? "", "utf8") });
        }
    }
    const chunks = [];
    for (const mod of CHUNK_MODULES) {
        const url = new URL(mod.spec, `file://${REPO_ROOT.replace(/\\/g, "/")}/`).href;
        let bytes = 0;
        if (existsSync(new URL(url))) {
            const loaded = await import(url);
            bytes = Buffer.byteLength(loaded[mod.export] ?? "", "utf8");
        }
        chunks.push({ name: mod.name, bytes });
    }
    const eagerBytes = eager.reduce((sum, m) => sum + m.bytes, 0);
    const chunkBytes = chunks.reduce((sum, m) => sum + m.bytes, 0);
    return { eager, chunks, eagerBytes, chunkBytes, totalBytes: eagerBytes + chunkBytes };
}

function readBaseline() {
    if (!existsSync(BASELINE_FILE)) return null;
    try {
        return JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
    } catch {
        return null;
    }
}

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const gate = args.includes("--gate");
const updateBaseline = args.includes("--update-baseline");

let result;
try {
    result = await measure();
} catch (err) {
    console.error(`analyze-renderer-bundle: failed to import renderer modules: ${err.message}`);
    process.exit(2);
}

if (updateBaseline) {
    const baseline = {
        issue: 981,
        eagerBytes: result.eagerBytes,
        // Issue #981 (round 3): small headroom so measurement noise never
        // reddens CI; a regressive re-integration of a moved bucket is far
        // above this margin, so the gate still fails.
        marginPercent: 5,
        note: "Eager inline-entry byte budget. Update only in the same PR that intentionally grows the eager bundle; the gate fails any PR that pushes it past eagerBytes + marginPercent.",
    };
    writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2) + "\n", "utf8");
    console.log(`baseline updated: eagerBytes=${baseline.eagerBytes} marginPercent=${baseline.marginPercent}`);
}

if (asJson) {
    const baseline = readBaseline();
    console.log(JSON.stringify({ ...result, baseline }, null, 2));
} else {
    console.log("renderer bundle (issue #920/#942) — eager inline entry vs on-demand chunks\n");
    console.log("EAGER entry modules:");
    for (const m of result.eager) console.log(`  ${m.name.padEnd(18)} ${String(m.bytes).padStart(8)} bytes`);
    console.log(`  ${"TOTAL eager".padEnd(18)} ${String(result.eagerBytes).padStart(8)} bytes`);
    console.log("\nOn-demand chunks (loaded on Routers/Guide tab activation):");
    for (const m of result.chunks) console.log(`  ${m.name.padEnd(18)} ${String(m.bytes).padStart(8)} bytes`);
    console.log(`  ${"TOTAL chunks".padEnd(18)} ${String(result.chunkBytes).padStart(8)} bytes`);
    const baseline = readBaseline();
    if (baseline) {
        const delta = result.eagerBytes - baseline.eagerBytes;
        console.log(`\nbaseline eager budget: ${baseline.eagerBytes} bytes (delta ${delta >= 0 ? "+" : ""}${delta})`);
    } else {
        console.log("\nno baseline recorded yet (run with --update-baseline)");
    }
}

if (gate) {
    const baseline = readBaseline();
    if (!baseline) {
        console.error("gate: no baseline recorded — run --update-baseline first");
        process.exit(2);
    }
    const limit = Math.floor(baseline.eagerBytes * (1 + (baseline.marginPercent ?? 0) / 100));
    if (result.eagerBytes > limit) {
        console.error(`gate FAILED: eager entry ${result.eagerBytes} bytes > limit ${limit} bytes (baseline ${baseline.eagerBytes} +${baseline.marginPercent ?? 0}% margin, +${result.eagerBytes - limit}). A heavy bucket returned to the eager entry (issues #920/#942/#963/#981).`);
        process.exit(1);
    }
    console.log(`gate OK: eager entry ${result.eagerBytes} bytes <= limit ${limit} bytes (baseline ${baseline.eagerBytes} +${baseline.marginPercent ?? 0}% margin)`);
}

#!/usr/bin/env node
// Issue #802: dedicated e2e suite for the BULK router lifecycle. The main suite
// (scripts/e2e.mjs) runs flows 23 (bulk export/import round-trip, #750) and 25
// (bulk lifecycle + caps + 429, #802) inside the full walk; this script boots
// the same real loopback server over a throwaway COPILOT_HOME and runs ONLY
// the bulk domain, so a bulk-only regression can be triaged with one command:
//
//   npm run e2e:bulk
//
// Same harness and conventions as the main suite (issue #430 split): real
// loopback server, throwaway COPILOT_HOME, masked token, best-effort teardown
// (#143) and a wall-clock budget guard overridable with E2E_TIMEOUT_MS (#584
// pattern). Acceptance: prints `e2e:bulk ok N/N` and exits non-zero on any
// failure.

import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const e2eUrl = (name) => pathToFileURL(join(repoRoot, "scripts", "e2e", name)).href;

const { closeServer, removeTempDir, createHarness, mask, STUB_CATALOG, ROUTER } = await import(e2eUrl("helpers.mjs"));

// ---- isolated home FIRST: COPILOT_HOME is frozen at module-init of the
// persistence modules, so every import below must happen AFTER this line.
const home = await mkdtemp(join(tmpdir(), "model-router-e2e-bulk-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const { startServer } = await import(pathToFileURL(join(repoRoot, "model-router", "server.mjs")).href);
const routing = await import(pathToFileURL(join(repoRoot, "model-router", "routing.mjs")).href);

// Router saves/loads validate model ids against the detected catalog, so the
// e2e stub catalog must be visible to routing-core as well (same as the main
// suite does at boot).
routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);

const appliedPins = [];
const harness = createHarness({ home, repoRoot });

let entry;
try {
    entry = await startServer({
        fetchCatalog: async () => STUB_CATALOG,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async (doc) => {
            appliedPins.push(doc);
            return true;
        },
        logError: (error) => {
            harness.failures.push(`unexpected server error logged: ${error?.stack ?? error}`);
        },
    });
} catch (error) {
    console.error(`FAIL boot: ${error?.stack ?? error}`);
    await removeTempDir(home);
    process.exit(1);
}

harness.attachServer(entry);

// Wall-clock budget guard (same pattern as the main suite, issue #584).
const E2E_TIMEOUT_DEFAULT_MS = 8 * 60 * 1000;
const e2eTimeoutMs = (() => {
    const raw = Number(process.env.E2E_TIMEOUT_MS);
    if (Number.isFinite(raw) && raw > 0) return raw;
    if (process.env.E2E_TIMEOUT_MS !== undefined) {
        console.warn(`e2e:bulk: ignoring invalid E2E_TIMEOUT_MS="${process.env.E2E_TIMEOUT_MS}", using ${E2E_TIMEOUT_DEFAULT_MS}ms`);
    }
    return E2E_TIMEOUT_DEFAULT_MS;
})();
const budgetTimer = setTimeout(() => {
    console.error(`e2e:bulk: wall-time budget of ${e2eTimeoutMs}ms exceeded — aborting (override with E2E_TIMEOUT_MS, #584)`);
    const abort = async () => {
        try {
            await closeServer(entry);
        } catch { /* best effort */ }
        try {
            await removeTempDir(home);
        } catch { /* best effort */ }
        process.exit(1);
    };
    abort();
}, e2eTimeoutMs);
budgetTimer.unref();

const base = entry.url;
const token = entry.token;
console.log(`e2e:bulk: server on ${base} (token ${mask(token)}), data dir ${relative(process.cwd(), home) || home}`);

const ctx = { harness, base, token, home, artifacts, repoRoot, routing, startServer, appliedPins };

try {
    // Flow 23 (bulk-profiles.mjs) exports the shared ROUTER fixture by name,
    // so seed it first — the bulk domain owns everything after this point.
    const seeded = await harness.post("routers/save", ROUTER);
    if (seeded.res.status !== 200) {
        harness.failures.push(`seed ROUTER save: ${seeded.text}`);
    }

    const { run: runBulkProfiles } = await import(e2eUrl("bulk-profiles.mjs"));
    const { run: runBulkLifecycle } = await import(e2eUrl("bulk-lifecycle.mjs"));

    await runBulkProfiles(ctx);
    await runBulkLifecycle(ctx);
} finally {
    clearTimeout(budgetTimer);
}

// Best-effort teardown (issue #143): close, remove, then report.
await closeServer(entry);
const cleanedUp = await removeTempDir(home);
if (!cleanedUp && existsSync(home)) console.warn(`e2e:bulk: warning: temp home still present after cleanup: ${home}`);

const total = 2;
const passed = harness.passed();
if (harness.failures.length) {
    console.error(`e2e:bulk: ${passed}/${total} flows pass; ${harness.failures.length} problem(s):`);
    for (const failure of harness.failures) console.error(` - ${failure}`);
    process.exit(1);
}
console.log(`e2e:bulk: ok ${passed}/${total}`);

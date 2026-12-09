#!/usr/bin/env node
// Issue #128: REAL end-to-end suite for the loopback server + renderer.
// Issue #430: the suite was split into domain modules under scripts/e2e/; this
// file is only the entry orchestrator — boot, ordered flow dispatch, teardown —
// so `npm run e2e` keeps the exact same interface (prints ok N/N, exits
// non-zero on failure).
//
// Unlike scripts/smoke.mjs (which only runs `node --check`) this boots the
// actual server (startServer from model-router/server.mjs) on an ephemeral
// 127.0.0.1 port, points COPILOT_HOME at a throwaway directory, and drives the
// documented flows over HTTP:
//
//   1. GET /routing and GET /routers reply with Cache-Control: no-store and a revision.
//   2. POST /routers/save with the token -> 200, the router shows up in GET /routers.
//   3. POST /routing (config save) -> 200 with a new revision; POST /routers/apply ->
//      200 and GET /routing reflects the applied router (model pins).
//   4. POST /undo -> restores the previous state.
//   5. POST with a stale revision -> 412 with a ClientError body (never a 500).
//   6. POST without the token -> 403; GET /catalog answers with the catalog + diagnostics.
//      GET /events without the token -> 403 and no SSE slot is used (#197).
//   7. GET / embeds BOOT.routerToken and all client-*.mjs modules.
//   8. The pins /routers/apply wrote survive a restart: a second, independent
//      server over the same COPILOT_HOME reads them back from disk, and undo on
//      that rebooted process restores the saved state (issue #264).
//   9. A save sent with the real revision a client was handed, after a second
//      writer advanced the file, is rejected with a 412 conflict (If-Match style
//      precondition) on both /routing and /routers/save; a non-stale save passes.
//   10. GET /catalog is partitioned by provider so the renderer can filter to a
//      single manufacturer: selecting one provider yields exactly its models and
//      never leaks another's (issue #264).
//   11. A per-agent model pin (routing.subagents.agents.<type>.model) saved over
//      HTTP is persisted to disk, handed to the applySubagentSettings hook, and
//      projected onto the SubagentSettings wire shape the SDK consumes (issue #335).
//   12. Undo after a FAILED apply: a rejected /routers/apply (400) leaves the undo
//      stack untouched — the next undo still restores the pre-save state.
//   13. Pins with an EMPTY catalog: pin validation is a strict no-op without a
//      catalog, so the save is accepted and every pin is kept verbatim.
//   14. Invalid request bodies over HTTP: malformed JSON and an unsafe router name
//      answer curated 400s; an oversized body fails safely (no 500, no write,
//      server still answering).
//   15. A sanitized 500: a throwaway server whose catalog dependency throws answers
//      GET /catalog with the generic #108 body only, logs the detail on the
//      machine-local channel, and survives the failure.
//   16-18. Critical-route coverage (issue #559): read paths + guards, the
//      /routers/delete + /routers/undo cycle, and POST /reset + undo restore.
//   19-21. Catalog injection (issue #725, PR #720/#710): the routes resolve the
//      catalog once BEFORE the routing lock and inject the pre-resolved snapshot
//      into save/load/reset/undo — pin validation and healing run against it,
//      the 412 revision-conflict contract is unchanged, and a later catalog
//      resolution cannot flip a verdict made from the pre-lock snapshot.
//   22. Single-router export/import (issue #736): GET /routers/export-router
//      ships a strict-whitelist, secret-free profile and POST
//      /routers/import-router validates it strictly (format, version no-echo,
//      unknown fields, injected secrets, unknown routers) before the write.
//   23. Bulk export/import with selection (issue #750): GET
//      /routers/export-bulk?name=...&name=... ships a strict-whitelist,
//      secret-free bulk document and POST /routers/import-bulk validates the
//      whole document BEFORE any write (all-or-nothing, per-item machine
//      codes) before landing the write behind the usual undo/412 contract.
//   24. Real 429 + Retry-After (issue #766): throwaway loopback servers hammer
//      POSTs over HTTP — a ROUTER_RATE_LIMIT_PER_MIN=1 budget answers the
//      second POST with a sanitized 429 + Retry-After + no-store (GETs never
//      counted), and an injected short-window limiter proves the budget resets
//      once the window elapses.
//   25. Bulk lifecycle over real HTTP (issue #802): bulk import creates and
//      updates routers in place, apply + undo carry the imported catalog
//      pin, delete + undo restore the store, the bulk item cap and the
//      MAX_BODY_BYTES coherence (#791) answer curated client errors, and the
//      POST rate limiter gates bulk writes with a real 429.
//   26. Metrics + history over real HTTP (issue #803): GET /routers/metrics is
//      token-guarded (401 without a valid X-Router-Token) and no-store; landed
//      apply/import/undo mutations produce coherent counters (per-router
//      buckets summing to the totals, undoOk totals-only); and the append-only
//      history rotates down to the 50-entry bound once more than 50 entries
//      land, with the newest entries surviving.
//   27. Metrics LRU cap over real HTTP (issue #822): a throwaway server
//      booted with ROUTER_METRICS_MAX_ROUTERS=3 lands 4 routers via the bulk
//      API — only the newest 3 buckets survive in GET /routers/metrics — an
//      evicted router reappears on re-import, and the eviction is LRU (a
//      touched bucket refreshes its recency and the stalest one is evicted).
//   28-30. SSE streaming + catalog flows over real HTTP (issue #839): the
//      full SSE lifecycle (connect, retry/connected frames, heartbeats, a
//      routing broadcast triggered by a real save, clean disconnect with slot
//      and timer cleanup), the GET /catalog wire shape with no-store, and the
//      single-flight coalescing of /catalog?refresh=1 (N concurrent requests
//      -> one upstream download, same snapshot for all, fresh reads keyed
//      apart).
//   31. Corrupt routing.json quarantine + recovery (issue #861): a throwaway
//      server boots in safe mode over a truncated routing.json (defaults
//      served, one visible diagnostic, the corrupt bytes untouched on disk),
//      a subsequent save quarantines the original bytes into
//      routing.json.corrupt and leaves a valid routing.json behind.
//   33-35. Round-34 features over real HTTP (issue #900): GET /routers/drift
//      (stale-id contract, TTL cache, ?force=1 strict no-op, per-route 429),
//      a forced failover routerDecide exposing servedBy/fallbackUsed on the
//      result and on the canvas trail (GET / BOOT.failoverTrail), and a
//      compact save -> apply -> pins -> 412 -> catalog -> undo journey.
//      (Import/export round-trips over HTTP with no-store: flow 32.)
//
// Domain layout (issue #430), each module exporting run(ctx) with the asserts
// unchanged from the former single file:
//
//   scripts/e2e/helpers.mjs     shared fixtures + HTTP harness (get/post/check/report)
//   scripts/e2e/basics.mjs      flow 1   (no-store GETs + revision)
//   scripts/e2e/routers.mjs     flows 2-4 (router save, apply, undo)
//   scripts/e2e/conflicts.mjs   flows 5 + 9 (412 optimistic-concurrency contract)
//   scripts/e2e/sse.mjs         flow 6   (token guard, SSE slots, sanitized catalog)
//   scripts/e2e/canvas.mjs      flow 7   (HTML boot: BOOT.routerToken + client modules)
//   scripts/e2e/persistence.mjs flow 8   (pins survive a server restart)
//   scripts/e2e/catalog.mjs     flow 10  (provider partition of GET /catalog)
//   scripts/e2e/subagent.mjs    flow 11  (per-agent pin persisted + projected)
//   scripts/e2e/gaps.mjs        flows 12-15 (coverage gaps found by the #516 audit)
//   scripts/e2e/coverage.mjs    flows 16-18 (critical-route coverage, #559)
//   scripts/e2e/router-profiles.mjs flow 22 (single-router export/import, #736)
//   scripts/e2e/import-export.mjs   flow 32 (export/import + prompt-safety, #879)
//   scripts/e2e/bulk-profiles.mjs   flow 23 (bulk export/import, #750)
//   scripts/e2e/bulk-lifecycle.mjs  flow 25 (bulk lifecycle + caps + 429, #802)
//   scripts/e2e/metrics-history.mjs flow 26 (metrics endpoint + history rotation, #803)
//   scripts/e2e/metrics-lru.mjs     flow 27 (metrics LRU cap over HTTP, #822)
//   scripts/e2e/streaming.mjs       flows 28-30 (SSE lifecycle + catalog
//                                   shape + refresh coalescing, #839)
//   scripts/e2e/rate-limit.mjs      flow 24 (real 429 + Retry-After, #766)
//   scripts/e2e/round34.mjs         flows 33-35 (drift endpoint, failover
//                                   decide observability, round-34 journey, #900)
//   scripts/e2e/injection.mjs   flows 19-21 (pre-resolved catalog injection, #725)
//   scripts/e2e/quarantine.mjs  flow 31   (corrupt routing.json quarantine +
//                                   recovery, #861)
//
// Acceptance: "npm run e2e" prints ok N/N and exits non-zero on failure. No
// secrets are logged: the per-instance token is only ever printed masked. The
// user's real files are never touched: everything runs in a temp dir that is
// removed on exit. Removal and server close are best-effort (issue #143) — a
// Windows EBUSY warns instead of rejecting, so teardown cannot turn a green run
// red nor hide the flow results behind an unhandled rejection.

import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const e2eUrl = (name) => pathToFileURL(join(repoRoot, "scripts", "e2e", name)).href;

// Issue #143: one source for the resilient teardown and the leak regex, shared
// with the unit suites. Loaded before the boot so the failure path can clean up.
const { closeServer, removeTempDir, createHarness, mask, STUB_CATALOG } = await import(e2eUrl("helpers.mjs"));
// Issue #859: bounded retry for known-flaky flows (EPERM/EBUSY on temp paths
// only — assertion failures and other errnos are never retried).
const { withFlakyRetry } = await import(e2eUrl("retry.mjs"));

// ---- 1. Isolated home + stub catalog ---------------------------------------
//
// COPILOT_HOME must be set BEFORE routing.mjs resolves ARTIFACT_DIR.
const home = await mkdtemp(join(tmpdir(), "model-router-e2e-"));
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
// e2e stub catalog must be visible to routing-core as well (extension.mjs does
// exactly this at boot: setDefaultCatalogLoader(fetchCatalog().providers)).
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
        // Errors that reach the log channel must never be echoed to the client;
        // collected (and asserted empty) so a silent 500 cannot slip through.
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

// Issue #584: wall-clock budget guard (mirrors the #555 ETIMEDOUT pattern in
// scripts/profile-server-startup.mjs). Without it a hung flow burns GitHub's
// default ~360 min job timeout (the e2e step has no job-level
// timeout-minutes). Override the budget with E2E_TIMEOUT_MS (ms). The timer is
// unref'd so it never keeps a healthy run alive, and it is cleared once the
// flows complete — the process can only linger if the event loop is stalled,
// which is exactly the hang this guard reports.
const E2E_TIMEOUT_DEFAULT_MS = 8 * 60 * 1000;
const e2eTimeoutMs = (() => {
    const raw = Number(process.env.E2E_TIMEOUT_MS);
    if (Number.isFinite(raw) && raw > 0) return raw;
    if (process.env.E2E_TIMEOUT_MS !== undefined) {
        console.warn(`e2e: ignoring invalid E2E_TIMEOUT_MS="${process.env.E2E_TIMEOUT_MS}", using ${E2E_TIMEOUT_DEFAULT_MS}ms`);
    }
    return E2E_TIMEOUT_DEFAULT_MS;
})();
const budgetTimer = setTimeout(() => {
    console.error(
        `e2e: wall-time budget of ${e2eTimeoutMs}ms exceeded — aborting (override with E2E_TIMEOUT_MS, #584)`
    );
    const abort = async () => {
        try {
            await closeServer(entry);
        } catch {
            /* best effort: the run is already failing */
        }
        try {
            await removeTempDir(home);
        } catch {
            /* best effort */
        }
        process.exit(1);
    };
    abort();
}, e2eTimeoutMs);
budgetTimer.unref();

const base = entry.url;
const token = entry.token;
console.log(`e2e: server on ${base} (token ${mask(token)}), data dir ${relative(process.cwd(), home) || home}`);

// Shared context handed to every domain module.
const ctx = { harness, base, token, home, artifacts, repoRoot, routing, startServer, appliedPins };

// ---- flows, in the exact original order ------------------------------------
const { run: runBasics } = await import(e2eUrl("basics.mjs"));
const { run: runRouters } = await import(e2eUrl("routers.mjs"));
const { runFlow5, runFlow9 } = await import(e2eUrl("conflicts.mjs"));
const { run: runSse } = await import(e2eUrl("sse.mjs"));
const { run: runCanvas } = await import(e2eUrl("canvas.mjs"));
const { run: runPersistence } = await import(e2eUrl("persistence.mjs"));
const { run: runCatalog } = await import(e2eUrl("catalog.mjs"));
const { run: runSubagent } = await import(e2eUrl("subagent.mjs"));
// Issue #516: coverage-gap domain, runs last among the existing domains — it
// temporarily swaps the process-wide catalog loader (flow 13) and boots a second
// server (flow 15), so nothing may run while it holds the loader.
const { run: runGaps } = await import(e2eUrl("gaps.mjs"));
// Issue #559: critical-route coverage domain (flows 16–18), runs after gaps so
// the /reset snapshot in flow 18 cannot perturb gaps' undo-stack assertions.
const { run: runCoverage } = await import(e2eUrl("coverage.mjs"));
// Issue #736: single-router export/import domain (flow 22), runs after coverage
// and before injection — like injection's flows it must not run while the
// catalog loader is swapped, so it slots in before injection takes the loader.
const { run: runRouterProfiles } = await import(e2eUrl("router-profiles.mjs"));
// Issue #879: export/import with prompt-safety validation (flow 32), runs right
// after router-profiles — like the other profile flows it must not run while
// the catalog loader is swapped (injection's flows do that later).
const { run: runImportExport } = await import(e2eUrl("import-export.mjs"));
// Issue #750: bulk export/import domain (flow 23), runs after router-profiles
// and before injection — like injection's flows it must not run while the
// catalog loader is swapped, so it slots in before injection takes the loader.
const { run: runBulkProfiles } = await import(e2eUrl("bulk-profiles.mjs"));
// Issue #802: bulk lifecycle domain (flow 25), runs after bulk-profiles and
// before rate-limit — like rate-limit it boots a throwaway second server and
// briefly flips ROUTER_RATE_LIMIT_PER_MIN / ROUTER_BULK_IMPORT_MAX_ITEMS env
// (restored in a finally), but never swaps the catalog loader.
const { run: runBulkLifecycle } = await import(e2eUrl("bulk-lifecycle.mjs"));
// Issue #803: metrics + history domain (flow 26), runs after bulk-lifecycle and
// before rate-limit — like bulk-lifecycle it boots a throwaway second server
// with a fresh history so its counter assertions are exact, but it never flips
// env or swaps the catalog loader, and it leaves the routers store as it found it.
const { run: runMetricsHistory } = await import(e2eUrl("metrics-history.mjs"));
// Issue #822: metrics LRU cap domain (flow 27), runs after metrics-history and
// before rate-limit — like metrics-history it boots a throwaway second server
// with a fresh metrics map (ROUTER_METRICS_MAX_ROUTERS=3, restored in a
// finally) so its eviction assertions are exact, but it never swaps the
// catalog loader, and it leaves the routers store as it found it.
const { run: runMetricsLru } = await import(e2eUrl("metrics-lru.mjs"));
// Issue #766: real rate-limit domain (flow 24), runs after bulk-profiles and
// before injection — it boots throwaway second servers and briefly flips the
// ROUTER_RATE_LIMIT_PER_MIN env (restored in a finally), but never swaps the
// catalog loader, so it slots in before injection takes the loader.
const { run: runRateLimit } = await import(e2eUrl("rate-limit.mjs"));
// Issue #839: SSE streaming + catalog domain (flows 28–30), runs after
// rate-limit and before injection — like metrics-lru it boots throwaway second
// servers (one with a short SSE heartbeat, one with a coalescing counting
// fetchCatalog) but never flips env or swaps the catalog loader, and it leaves
// the routers store as it found it (its routing save is undone).
const { run: runStreaming } = await import(e2eUrl("streaming.mjs"));
// Issue #900: round-34 features domain (flows 33–35), runs after streaming and
// before injection — like streaming it boots a throwaway second server (the
// per-route drift rate-limit one) and briefly swaps the default catalog loader
// (restored in a finally), so it must hold the loader only for its own flow and
// slots in before injection takes the loader exclusively.
const { run: runRound34 } = await import(e2eUrl("round34.mjs"));
// Issue #725: catalog-injection domain (flows 19–21), runs last — like gaps'
// flow 13 it swaps the process-wide catalog loader, so it must hold the loader
// exclusively and nothing may run while it does.
const { run: runInjection } = await import(e2eUrl("injection.mjs"));
// Issue #861: corrupt-routing quarantine domain (flow 31), runs last — it
// corrupts the on-disk routing.json and re-saves over it, so nothing may run
// after it and depend on the disk state or the once-per-process safe-mode
// warning.
const { run: runQuarantine } = await import(e2eUrl("quarantine.mjs"));

// Issue #859: every flow runs through the bounded retry wrapper. It re-runs a
// flow ONLY when the error matches the known-flaky signature (EPERM/EBUSY on
// one of this run's temp paths); assertion failures and every other errno
// propagate immediately, so real regressions are never masked. Attempt counts
// are logged so persistent failures stay visible.
const tempPaths = [home, tmpdir()];
const run = (name, fn) => withFlakyRetry(name, () => fn(ctx), { tempPaths });

await run("basics", runBasics);
await run("routers", runRouters);
await run("conflicts-5", runFlow5);
await run("sse", runSse);
await run("canvas", runCanvas);
const restartEntry = await run("persistence", runPersistence);
await run("conflicts-9", runFlow9);
await run("catalog", runCatalog);
await run("subagent", runSubagent);
await run("gaps", runGaps);
await run("coverage", runCoverage);
await run("router-profiles", runRouterProfiles);
await run("import-export", runImportExport);
await run("bulk-profiles", runBulkProfiles);
await run("bulk-lifecycle", runBulkLifecycle);
await run("metrics-history", runMetricsHistory);
await run("metrics-lru", runMetricsLru);
await run("rate-limit", runRateLimit);
await run("streaming", runStreaming);
await run("round34", runRound34);
await run("injection", runInjection);
await run("quarantine", runQuarantine);

// ---- teardown ---------------------------------------------------------------
// Stop the wall-clock budget so the process can exit normally if the event loop
// is healthy (issue #584).
clearTimeout(budgetTimer);

// Best-effort (issue #143): a Windows EBUSY on the temp home used to reject here
// and mask the flow results. Close first, then remove, then report.
if (restartEntry) await closeServer(restartEntry);
await closeServer(entry);
const cleanedUp = await removeTempDir(home);

// A logged internal error means some handler threw and the client got a
// sanitized 500 — a real failure even if the status assertions happened to pass.
// Leftover temp directories, by contrast, are an environment nuisance: warned,
// never a failure, so cleanup can no longer turn a green run red.
if (!cleanedUp && existsSync(home)) console.warn(`e2e: warning: temp home still present after cleanup: ${home}`);

const total = 35;
const passed = harness.passed();
if (harness.failures.length) {
    console.error(`e2e: ${passed}/${total} flows pass; ${harness.failures.length} problem(s):`);
    for (const failure of harness.failures) console.error(` - ${failure}`);
    process.exit(1);
}
console.log(`e2e: ok ${passed}/${total}`);

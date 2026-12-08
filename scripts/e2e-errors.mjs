#!/usr/bin/env node
// Issue #668: dedicated e2e suite for the server's ERROR PATHS. The main suite
// (scripts/e2e.mjs) walks the happy paths plus a few curated conflicts; this
// script isolates the four real-world failure flows a canvas user can hit and
// asserts them by STATUS CODE and BEHAVIOR only — never by the English text of
// a message, because the error contract may move to stable codes (grill note
// on #668):
//
//   1. 412 precondition: a router save / routing save carrying a stale
//      baseRevision is refused with 412 + conflict:true and the CURRENT disk
//      revision; nothing is written; a save with the fresh revision passes.
//   2. undo after apply: /routers/apply lands the router's pins, and POST /undo
//      restores the exact pre-apply routing (response body AND disk view).
//   3. catalog down: a throwaway server whose fetchCatalog throws answers
//      GET /catalog with the sanitized generic error and keeps serving; and a
//      pin save against an EMPTY catalog is accepted with the pin verbatim
//      (no healing, no rejection) — the blip degrades, never crashes.
//   4. apply under lock: concurrent /routers/apply calls and an apply racing a
//      POST /routing serialize under the cross-process lock (#637/#523): every
//      writer answers 200 (apply never answers 412) and every pin lands — no
//      silent lost update.
//
// Same harness and conventions as the main suite (issue #430 split): real
// loopback server, throwaway COPILOT_HOME, masked token, best-effort teardown
// (#143) and a wall-clock budget guard overridable with E2E_TIMEOUT_MS (#584
// pattern). Acceptance: prints `ok 4/4` and exits non-zero on any failure.

import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const e2eUrl = (name) => pathToFileURL(join(repoRoot, "scripts", "e2e", name)).href;

// ---- isolated home FIRST: COPILOT_HOME is frozen at module-init of the
// persistence modules, so every import below must happen AFTER this line or the
// server would silently use the REAL user home (leftover routers, real
// routing.json) instead of the throwaway one.
const home = await mkdtemp(join(tmpdir(), "model-router-e2e-errors-"));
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

// Resilient teardown + leak regex shared with the main suite and unit tests (#143).
const { closeServer, removeTempDir, createHarness, mask, STUB_CATALOG, ROUTER } = await import(e2eUrl("helpers.mjs"));
const { GENERIC_INTERNAL_ERROR } = await import(
    pathToFileURL(join(repoRoot, "model-router", "server", "http.mjs")).href
);

const { startServer } = await import(pathToFileURL(join(repoRoot, "model-router", "server.mjs")).href);
const routing = await import(pathToFileURL(join(repoRoot, "model-router", "routing.mjs")).href);
routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);

const harness = createHarness({ home, repoRoot });

let entry;
try {
    entry = await startServer({
        fetchCatalog: async () => STUB_CATALOG,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        // Any internal error reaching the log channel is a real failure even if
        // the status assertions happen to pass.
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

// Wall-clock budget guard (#584 pattern): a hung flow must not burn the CI job
// timeout. Override with E2E_TIMEOUT_MS (ms); unref'd so a healthy run exits.
const E2E_TIMEOUT_DEFAULT_MS = 3 * 60 * 1000;
const timeoutMs = (() => {
    const raw = Number(process.env.E2E_TIMEOUT_MS);
    if (Number.isFinite(raw) && raw > 0) return raw;
    if (process.env.E2E_TIMEOUT_MS !== undefined) {
        console.warn(`e2e:errors: ignoring invalid E2E_TIMEOUT_MS="${process.env.E2E_TIMEOUT_MS}", using ${E2E_TIMEOUT_DEFAULT_MS}ms`);
    }
    return E2E_TIMEOUT_DEFAULT_MS;
})();
const budgetTimer = setTimeout(() => {
    console.error(`e2e:errors: wall-time budget of ${timeoutMs}ms exceeded — aborting (override with E2E_TIMEOUT_MS, #584)`);
    (async () => {
        try { await closeServer(entry); } catch { /* already failing */ }
        try { await removeTempDir(home); } catch { /* best effort */ }
        process.exit(1);
    })();
}, timeoutMs);
budgetTimer.unref();

const { get, post, check, report, assertNoPathLeak } = harness;
console.log(`e2e:errors: server on ${entry.url} (token ${mask(entry.token)}), data dir ${relative(process.cwd(), home) || home}`);

// ---- flow 1: 412 precondition on stale revisions -----------------------------
report(
    "1/4 stale baseRevision -> 412 conflict (routers/save and /routing), nothing written, fresh revision passes",
    await check("flow 1 (412 precondition)", async () => {
        const rev0 = (await get("routers")).json.revision;

        // Baseline save establishes a fresh routers revision.
        const saved = await post("routers/save", ROUTER);
        assert.equal(saved.res.status, 200, `baseline save: ${saved.text}`);
        const rev1 = saved.json.revision;
        assert.notEqual(rev1, rev0, "the save advanced the routers revision");

        // Stale router save -> 412 with the CURRENT revision, no write.
        const staleRouter = await post("routers/save", { ...ROUTER, baseRevision: rev0 });
        assert.equal(staleRouter.res.status, 412, `stale router save -> 412, got ${staleRouter.res.status}: ${staleRouter.text}`);
        assert.equal(staleRouter.json.conflict, true, "the 412 body flags the conflict");
        assert.equal(staleRouter.json.revision, rev1, "the 412 carries the current routers revision");
        assertNoPathLeak(staleRouter.text, "the router 412 body");

        // Stale routing save -> 412 with the current routing revision.
        const routingView = await get("routing");
        const revA = routingView.json.revision;
        const staleRouting = await post("routing", { baseRevision: `${revA}stale`, roles: { plan: { model: "custom/strong", effort: "high" } } });
        assert.equal(staleRouting.res.status, 412, `stale routing save -> 412, got ${staleRouting.res.status}: ${staleRouting.text}`);
        assert.equal(staleRouting.json.conflict, true, "the routing 412 flags the conflict");
        assert.equal(staleRouting.json.revision, revA, "the 412 carries the current routing revision");
        assertNoPathLeak(staleRouting.text, "the routing 412 body");

        // Neither refused write landed.
        const after = await get("routing");
        assert.equal(after.json.revision, revA, "the refused routing save did not advance the revision");
        assert.equal(after.json.routing.roles.plan.model, "custom/plan", "the refused routing save did not touch the pins");

        // The same saves with the fresh revisions pass.
        const freshRouter = await post("routers/save", { ...ROUTER, baseRevision: rev1 });
        assert.equal(freshRouter.res.status, 200, `fresh router save: ${freshRouter.text}`);
        const freshRouting = await post("routing", { baseRevision: revA, roles: { plan: { model: "custom/strong", effort: "high" } } });
        assert.equal(freshRouting.res.status, 200, `fresh routing save: ${freshRouting.text}`);
        assert.equal(freshRouting.json.routing.roles.plan.model, "custom/strong", "the fresh save landed");
    })
);

// ---- flow 2: undo after apply restores ---------------------------------------
report(
    "2/4 /routers/apply lands the pins and POST /undo restores the exact pre-apply routing",
    await check("flow 2 (undo after apply)", async () => {
        // Distinctive pre-apply state so the restore is unambiguous.
        const parked = await post("routing", { roles: { plan: { model: "custom/strong", effort: "high" } } });
        assert.equal(parked.res.status, 200, `parking save: ${parked.text}`);
        const preRouting = parked.json.routing;

        // Apply the demo router: deep-design -> plan/custom/plan, quick-edit -> execute/custom/flash.
        const apply = await post("routers/apply", { name: ROUTER.name });
        assert.equal(apply.res.status, 200, `apply: ${apply.text}`);
        assert.equal(apply.json.routing.roles.plan.model, "custom/plan", "apply pinned the plan role");
        assert.equal(apply.json.routing.roles.execute.model, "custom/flash", "apply pinned the execute role");

        // Undo swaps back to the pre-apply snapshot, body AND disk.
        const undo = await post("undo", {});
        assert.equal(undo.res.status, 200, `undo: ${undo.text}`);
        assert.deepEqual(undo.json.routing, preRouting, "undo restored the exact pre-apply routing");
        const view = await get("routing");
        assert.deepEqual(view.json.routing, preRouting, "the restored routing is what disk serves");
    })
);

// ---- flow 3: catalog down degrades without crashing --------------------------
report(
    "3/4 catalog down: sanitized 500 + server alive; empty catalog keeps pins verbatim (no crash, no healing)",
    await check("flow 3 (catalog down)", async () => {
        // Part A: a throwaway server whose fetchCatalog throws. The client gets
        // ONLY the generic sanitized error (#108), no path/token leak, and the
        // server keeps serving unrelated endpoints.
        const boomErrors = [];
        const boomEntry = await startServer({
            fetchCatalog: async () => {
                throw new Error(`catalog exploded near ${home}`); // path embedded on purpose: must never reach the client
            },
            fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
            applySubagentSettings: async () => true,
            logError: (error) => boomErrors.push(error),
        });
        try {
            const res = await fetch(`${boomEntry.url}catalog`);
            assert.equal(res.status, 500, `throwing catalog -> 500, got ${res.status}`);
            const text = await res.text();
            const body = JSON.parse(text);
            assert.deepEqual(Object.keys(body), ["error"], "the 500 body holds nothing but the generic error");
            assert.equal(body.error, GENERIC_INTERNAL_ERROR, "the generic sanitized message, verbatim");
            assert.equal(res.headers.get("cache-control"), "no-store", "the 500 is no-store");
            assert.ok(!text.includes(home), "the 500 body never leaks the temp home path");
            assertNoPathLeak(text, "the sanitized 500 body");
            assert.ok(boomErrors.length >= 1, "the failure detail reached the machine-local log channel");

            const alive = await fetch(`${boomEntry.url}routing`);
            assert.equal(alive.status, 200, "the server keeps serving after the catalog failure");
        } finally {
            await closeServer(boomEntry);
        }

        // Part B: a catalog blip at save time. Pin validation is a strict no-op
        // without a catalog, so the save is accepted and every pin is kept
        // verbatim — degradation, not rejection. The loader is process-wide:
        // restore it in a finally.
        routing.setDefaultCatalogLoader(async () => []);
        try {
            const saved = await post("routing", { roles: { plan: { model: "custom/strong", effort: "high" } } });
            assert.equal(saved.res.status, 200, `save with empty catalog: ${saved.text}`);
            assert.equal(saved.json.routing.roles.plan.model, "custom/strong", "the pin survives verbatim (no healing, no rejection)");
            const view = await get("routing");
            assert.equal(view.json.routing.roles.plan.model, "custom/strong", "GET /routing agrees");
        } finally {
            routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);
        }
    })
);

// ---- flow 4: concurrent applies serialize under the lock ---------------------
report(
    "4/4 concurrent /routers/apply + apply racing POST /routing: all 200, every pin lands (no lost update)",
    await check("flow 4 (apply under lock)", async () => {
        // Two routers patching DISJOINT roles (plan vs execute): concurrent
        // applies of the same role are last-writer-wins by design, so disjoint
        // pins are what makes "every pin lands" an order-independent invariant.
        const planRouter = {
            version: 1,
            name: "e2e-plan-only",
            switching: "manual",
            routes: [{ name: "deep-arch", models: ["custom/strong"] }],
        };
        const execRouter = {
            version: 1,
            name: "e2e-exec-only",
            switching: "manual",
            routes: [{ name: "quick-docs", models: ["custom/flash"] }],
        };
        const savedPlan = await post("routers/save", planRouter);
        assert.equal(savedPlan.res.status, 200, `save plan router: ${savedPlan.text}`);
        const savedQuick = await post("routers/save", execRouter);
        assert.equal(savedQuick.res.status, 200, `save exec router: ${savedQuick.text}`);

        // Two applies at once: apply never answers 412 (#637 contract) and both
        // role pins land — the second writer waits for the lock and merges on
        // top of the first, whichever order the lock grants.
        const [applyA, applyB] = await Promise.all([
            post("routers/apply", { name: planRouter.name }),
            post("routers/apply", { name: execRouter.name }),
        ]);
        assert.equal(applyA.res.status, 200, `apply A: ${applyA.text}`);
        assert.equal(applyB.res.status, 200, `apply B waited for the lock instead of failing: ${applyB.text}`);
        const diskA = (await get("routing")).json.routing;
        assert.equal(diskA.roles.plan.model, "custom/strong", "apply A's plan pin survived");
        assert.equal(diskA.roles.execute.model, "custom/flash", "apply B's execute pin survived");
        assert.ok(
            [planRouter.name, execRouter.name].includes(diskA.activeRouter?.name),
            "the active-router snapshot is the last serialized apply"
        );

        // An apply racing a POST /routing: different roles, so both writes must
        // land (the pre-#637 repro lost one silently).
        const [applyC, routingSave] = await Promise.all([
            post("routers/apply", { name: ROUTER.name }),
            post("routing", { roles: { execute: { model: "custom/flash", effort: "low" } } }),
        ]);
        assert.equal(applyC.res.status, 200, `apply C: ${applyC.text}`);
        assert.equal(routingSave.res.status, 200, `racing routing save: ${routingSave.text}`);
        const diskC = (await get("routing")).json.routing;
        assert.equal(diskC.roles.plan.model, "custom/plan", "the applied plan pin survived the race");
        assert.equal(diskC.roles.execute.model, "custom/flash", "the racing save's execute pin survived the race");

        // The server is still healthy after the race.
        const alive = await get("routing");
        assert.equal(alive.res.status, 200, "the server keeps serving after the concurrent applies");
        assertNoPathLeak(applyC.text, "the apply 200 body");
    })
);

// ---- teardown -----------------------------------------------------------------
clearTimeout(budgetTimer);
await closeServer(entry);
const cleanedUp = await removeTempDir(home);
if (!cleanedUp && existsSync(home)) console.warn(`e2e:errors: warning: temp home still present after cleanup: ${home}`);

const total = 4;
const passed = harness.passed();
if (harness.failures.length) {
    console.error(`e2e:errors: ${passed}/${total} flows pass; ${harness.failures.length} problem(s):`);
    for (const failure of harness.failures) console.error(` - ${failure}`);
    process.exit(1);
}
console.log(`e2e:errors: ok ${passed}/${total}`);

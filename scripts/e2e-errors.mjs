#!/usr/bin/env node
// Issue #668: dedicated e2e suite for the server's ERROR PATHS. The main suite
// (scripts/e2e.mjs) walks the happy paths plus a few curated conflicts; this
// script isolates the five real-world failure flows a canvas user can hit and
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
//   5. import rollback (issue #689): a /routers/import whose SECOND router
//      write fails (deterministic fs-injection, #180/#198/#462 seam) leaves
//      both stores exactly as they were — routing.json restored byte-for-byte
//      and no imported router file on disk (#663 rollback, #687 in-lock).
//
// Issue #748 extends the suite with the /routers/import-router error flows
// (flows 6-12): malformed JSON body, oversized body (> MAX_BODY_BYTES), the
// POST token guard (403), duplicate router name on import (in-place overwrite
// contract), unknown router name on the profile/apply paths, curated 400s for
// bad pins / malformed docs, and the 412 conflict shape on a stale
// baseRevision. Every new flow asserts status codes AND response shapes.
//
// Same harness and conventions as the main suite (issue #430 split): real
// loopback server, throwaway COPILOT_HOME, masked token, best-effort teardown
// (#143) and a wall-clock budget guard overridable with E2E_TIMEOUT_MS (#584
// pattern). Acceptance: prints `ok 12/12` and exits non-zero on any failure.

import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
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
const { GENERIC_INTERNAL_ERROR, MAX_BODY_BYTES, REVISION_CONFLICT_ERROR } = await import(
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
    "1/12 stale baseRevision -> 412 conflict (routers/save and /routing), nothing written, fresh revision passes",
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
    "2/12 /routers/apply lands the pins and POST /undo restores the exact pre-apply routing",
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
    "3/12 catalog down: sanitized 500 + server alive; empty catalog keeps pins verbatim (no crash, no healing)",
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
            // Issue #688: the generic 500 also carries its stable code.
            assert.deepEqual(Object.keys(body), ["error", "code"], "the 500 body holds nothing but the generic error and its code");
            assert.equal(body.error, GENERIC_INTERNAL_ERROR, "the generic sanitized message, verbatim");
            assert.equal(body.code, "internal-error");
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
    "4/12 concurrent /routers/apply + apply racing POST /routing: all 200, every pin lands (no lost update)",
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

// ---- flow 5: profile import fails mid-write and rolls both stores back ------
report(
    "5/12 /routers/import failing on the SECOND router write restores routing.json and routers exactly (in-lock rollback)",
    await check("flow 5 (import rollback)", async () => {
        // Issue #689 (covers #663/#687 end-to-end): inject a deterministic
        // failure on the SECOND router file's rename via the double-gated
        // fs-injection seam (#180/#198/#462). The first router write lands, the
        // second fails, and the best-effort rollback — which runs inside the
        // withRoutingLock critical section (#687) — must restore routing.json
        // byte-for-byte and remove the router written before the failure, so
        // the two stores are never left partitioned.
        const { ROUTING_FILE, ROUTERS_DIR } = await import(
            pathToFileURL(join(repoRoot, "model-router", "persistence", "paths.mjs")).href
        );
        const { injectFsFailure, clearInjectedFsFailure } = await import(
            pathToFileURL(join(repoRoot, "model-router", "persistence", "atomic-write.mjs")).href
        );

        // Distinctive pre-import state so the restore is unambiguous.
        const parked = await post("routing", { roles: { plan: { model: "custom/strong", effort: "high" } } });
        assert.equal(parked.res.status, 200, `parking save: ${parked.text}`);
        const originalRoutingBytes = await readFile(ROUTING_FILE, "utf8");
        const routersBefore = (await get("routers")).json.routers.map((r) => r.name);

        // Distinctive marker in the injected message so the expected logError
        // entry can be identified and excluded from the failure list.
        const marker = "e2e689-injected-import-failure";
        const prevInjectionFlag = process.env.COPILOT_ROUTER_FS_INJECTION;
        const prevNodeEnv = process.env.NODE_ENV;
        process.env.COPILOT_ROUTER_FS_INJECTION = "1";
        process.env.NODE_ENV = "test"; // second gate of the seam (#462)
        try {
            injectFsFailure("rename", "rollback-second-router.json", { message: marker });
            const res = await post("routers/import", {
                format: "copilot-model-router-profile",
                version: 1,
                exportedAt: new Date().toISOString(),
                routing: { version: 1, roles: { plan: { model: "custom/execute", effort: "high" } }, subagents: { agents: {} } },
                routers: [
                    { version: 1, name: "rollback-first-router", switching: "auto", routes: [{ name: "r1", models: ["custom/execute"] }] },
                    { version: 1, name: "rollback-second-router", switching: "auto", routes: [{ name: "r2", models: ["custom/execute"] }] },
                ],
            });
            // The injected EIO is not a curated ClientError, so the client gets
            // the sanitized generic 500 (#108) — never the failure detail.
            assert.equal(res.res.status, 500, `failed import -> 500, got ${res.res.status}: ${res.text}`);
            const body = JSON.parse(res.text);
            assert.deepEqual(Object.keys(body), ["error", "code"], "the 500 body holds nothing but the generic error and its code");
            assert.equal(body.error, GENERIC_INTERNAL_ERROR, "the generic sanitized message, verbatim");
            assertNoPathLeak(res.text, "the failed-import 500 body");

            // The failure really came from the injection: the expected logError
            // entry reached the machine-local channel, and it is the ONLY new
            // failure. Remove it from the harness list so a deliberate,
            // expected server error does not red the run.
            const expected = harness.failures.filter((f) => f.includes(marker));
            assert.ok(expected.length >= 1, "the injected failure reached the machine-local log channel");

            // routing.json restored byte-for-byte to the pre-import content.
            const restoredRouting = await readFile(ROUTING_FILE, "utf8");
            assert.equal(restoredRouting, originalRoutingBytes, "routing.json must be rolled back byte-for-byte");

            // Neither imported router landed: the first was removed by the
            // rollback (it did not exist before the import), the second never
            // completed its rename.
            assert.ok(!existsSync(join(ROUTERS_DIR, "rollback-first-router.json")), "the rolled-back router file must not exist");
            assert.ok(!existsSync(join(ROUTERS_DIR, "rollback-second-router.json")), "the failed router file must not exist");

            // The routers store and the disk view agree with the pre-import state.
            const routersAfter = await get("routers");
            assert.deepEqual(
                routersAfter.json.routers.map((r) => r.name),
                routersBefore,
                "the routers list is exactly the pre-import list"
            );
            const routingView = await get("routing");
            assert.equal(routingView.json.routing.roles.plan.model, "custom/strong", "GET /routing serves the restored pins");

            // The server keeps serving after the failed import.
            const alive = await get("catalog");
            assert.equal(alive.res.status, 200, "the server keeps serving after the rolled-back import");
        } finally {
            clearInjectedFsFailure();
            // Drop the injected, expected failure from the harness list even if
            // an assertion above aborted the flow early, so one failure does not
            // cascade into a confusing duplicate report.
            for (let i = harness.failures.length - 1; i >= 0; i -= 1) {
                if (harness.failures[i].includes(marker)) harness.failures.splice(i, 1);
            }
            if (prevInjectionFlag === undefined) delete process.env.COPILOT_ROUTER_FS_INJECTION;
            else process.env.COPILOT_ROUTER_FS_INJECTION = prevInjectionFlag;
            if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = prevNodeEnv;
        }
    })
);

// ---- flow 6: malformed JSON payload on /routers/import-router (#748) ---------
report(
    "6/12 /routers/import-router with a malformed JSON body -> curated 400 invalid-json-body, nothing written",
    await check("flow 6 (invalid JSON payload)", async () => {
        const before = (await get("routers")).json.revision;
        // Raw non-JSON body over the wire: readBody's JSON.parse failure is a
        // curated ClientError, so the client gets the stable code — never a 500.
        const res = await fetch(`${entry.url}routers/import-router`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: '{"format": "copilot-model-router-router-profile", "version": ',
        });
        const text = await res.text();
        assert.equal(res.status, 400, `malformed JSON -> 400, got ${res.status}: ${text}`);
        const body = JSON.parse(text);
        assert.deepEqual(Object.keys(body).sort(), ["code", "error"], "the 400 body carries only the wire text and its code");
        assert.equal(typeof body.error, "string", "the 400 carries a wire message");
        assert.equal(body.code, "invalid-json-body");
        assert.equal(res.headers.get("cache-control"), "no-store", "the 400 is no-store");
        assertNoPathLeak(text, "the malformed-JSON 400 body");
        assert.equal((await get("routers")).json.revision, before, "the refused import wrote nothing");
    })
);

// ---- flow 7: oversized body on /routers/import-router (#748) ------------------
report(
    "7/12 /routers/import-router over MAX_BODY_BYTES is rejected without any partial write",
    await check("flow 7 (oversized body)", async () => {
        const before = await get("routers");
        // The server destroys the socket mid-upload, so the client either sees
        // a connection failure or (if the 400 wins the race) the body-too-large
        // reply — same contract as http-body-limit.test.mjs over the wire.
        const padded = JSON.stringify({
            format: "copilot-model-router-router-profile",
            version: 1,
            exportedAt: new Date().toISOString(),
            router: { version: 1, name: "e2e748-oversized", switching: "manual", routes: [{ name: "lane", models: ["custom/plan"] }] },
            padding: "x".repeat(MAX_BODY_BYTES + 4096),
        });
        let status = null;
        let text = null;
        try {
            const res = await fetch(`${entry.url}routers/import-router`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                body: padded,
            });
            status = res.status;
            text = await res.text();
        } catch {
            // fetch failed: the socket was destroyed before the reply landed.
        }
        assert.notEqual(status, 200, "an oversized body must never be accepted");
        if (status !== null) {
            assert.equal(status, 400, `oversized body -> 400, got ${status}: ${text}`);
            const body = JSON.parse(text);
            assert.deepEqual(Object.keys(body).sort(), ["code", "error"], "the 400 body carries only the wire text and its code");
            assert.equal(body.error, "request body too large");
            assert.equal(body.code, "body-too-large");
            assertNoPathLeak(text, "the oversized-body 400");
        }
        const after = await get("routers");
        assert.equal(after.json.revision, before.json.revision, "the rejected upload did not move the routers revision");
        assert.deepEqual(
            after.json.routers.map((r) => r.name),
            before.json.routers.map((r) => r.name),
            "no partial router landed from the rejected upload"
        );
    })
);

// ---- flow 8: POST token guard on /routers/import-router (#748) ----------------
report(
    "8/12 /routers/import-router without or with a wrong token -> 403 guard shape, nothing written",
    await check("flow 8 (token guard)", async () => {
        const before = (await get("routers")).json.revision;
        const profile = {
            format: "copilot-model-router-router-profile",
            version: 1,
            exportedAt: new Date().toISOString(),
            router: { version: 1, name: "e2e748-notoken", switching: "manual", routes: [{ name: "lane", models: ["custom/plan"] }] },
        };
        const attempts = [
            ["no token header", { "Content-Type": "application/json" }],
            ["wrong token header", { "Content-Type": "application/json", "X-Router-Token": "e2e748-wrong-token" }],
        ];
        for (const [label, headers] of attempts) {
            const res = await fetch(`${entry.url}routers/import-router`, {
                method: "POST",
                headers,
                body: JSON.stringify(profile),
            });
            const text = await res.text();
            assert.equal(res.status, 403, `${label}: guard -> 403, got ${res.status}: ${text}`);
            const body = JSON.parse(text);
            assert.deepEqual(Object.keys(body), ["error", "code"], `${label}: the 403 body carries the guard text and its machine code`);
            assert.equal(body.error, "missing or invalid X-Router-Token", `${label}: fixed neutral guard text`);
            assert.equal(body.code, "invalid-router-token", `${label}: machine code from #745`);
            assertNoPathLeak(text, `the ${label} 403 body`);
        }
        assert.equal((await get("routers")).json.revision, before, "the refused posts wrote nothing");
    })
);

// ---- flow 9: duplicate router name on import (#748) ---------------------------
report(
    "9/12 importing a router whose name already exists overwrites in place (unique name, undo restores)",
    await check("flow 9 (duplicate name import)", async () => {
        // The import contract for a colliding name is an idempotent in-place
        // overwrite (saveRouter writes <name>.json), never a duplicate file or
        // a 5xx: the store keeps exactly one router with that name and one
        // undo step reverts the import.
        const original = {
            version: 1,
            name: "e2e748-dup",
            switching: "manual",
            routes: [{ name: "lane", models: ["custom/plan"] }],
        };
        const seeded = await post("routers/save", original);
        assert.equal(seeded.res.status, 200, `seed save: ${seeded.text}`);
        const countBefore = (await get("routers")).json.routers.length;

        const imported = await post("routers/import-router", {
            format: "copilot-model-router-router-profile",
            version: 1,
            exportedAt: new Date().toISOString(),
            router: {
                version: 1,
                name: "e2e748-dup",
                switching: "manual",
                routes: [{ name: "lane", models: ["custom/flash"] }],
            },
        });
        assert.equal(imported.res.status, 200, `duplicate-name import: ${imported.text}`);
        assert.equal(imported.json.router.name, "e2e748-dup", "the import answers with the landed router");
        const list = (await get("routers")).json.routers;
        const dupes = list.filter((r) => r.name === "e2e748-dup");
        assert.equal(dupes.length, 1, "the name stays unique — import is an in-place overwrite");
        assert.equal(list.length, countBefore, "the router count did not grow");
        assert.deepEqual(dupes[0].routes[0].models, ["custom/flash"], "the new pins replaced the old ones");
        assertNoPathLeak(imported.text, "the duplicate-name import 200 body");

        // One undo step reverts the whole import back to the seeded document.
        const undone = await post("routers/undo", {});
        assert.equal(undone.res.status, 200, `undo: ${undone.text}`);
        const restored = (await get("routers")).json.routers.find((r) => r.name === "e2e748-dup");
        assert.ok(restored, "the router still exists after the undo");
        assert.deepEqual(restored.routes[0].models, ["custom/plan"], "undo brought back the pre-import pins");
    })
);

// ---- flow 10: unknown router name on the profile/apply paths (#748) -----------
report(
    "10/12 unknown router name on export-router / delete / apply -> curated 400 router-not-found",
    await check("flow 10 (unknown router name)", async () => {
        // Export of a router that does not exist is a curated 400 with the
        // stable code — never a 500 and never a path echo.
        const missing = await get("routers/export-router?name=e2e748-absent");
        assert.equal(missing.res.status, 400, `export unknown -> 400, got ${missing.res.status}: ${missing.text}`);
        assert.equal(missing.json.code, "router-not-found");
        assertNoPathLeak(missing.text, "the export-router 400 body");

        // Deleting an unknown router: same curated shape, nothing removed.
        const deleted = await post("routers/delete", { name: "e2e748-absent" });
        assert.equal(deleted.res.status, 400, `delete unknown -> 400, got ${deleted.res.status}: ${deleted.text}`);
        assert.equal(deleted.json.code, "router-not-found");
        assertNoPathLeak(deleted.text, "the delete 400 body");

        // Applying an unknown router: curated 400, routing.json untouched.
        const routingBefore = await get("routing");
        const applied = await post("routers/apply", { name: "e2e748-absent" });
        assert.equal(applied.res.status, 400, `apply unknown -> 400, got ${applied.res.status}: ${applied.text}`);
        assert.equal(applied.json.code, "router-not-found");
        assertNoPathLeak(applied.text, "the apply 400 body");
        const routingAfter = await get("routing");
        assert.equal(routingAfter.json.revision, routingBefore.json.revision, "the refused apply wrote nothing");
    })
);

// ---- flow 11: bad pins / malformed doc on /routers/import-router (#748) -------
report(
    "11/12 /routers/import-router: unresolvable pin -> 400 pins-unconfirmed; malformed doc -> 400 invalid-router-doc",
    await check("flow 11 (import validation)", async () => {
        const before = (await get("routers")).json.revision;
        // Pin validation is strict for router profiles: an id the live catalog
        // cannot confirm is rejected with the stable code, never a silent write.
        // The unresolvable pin must be a bare id: resolveOrNull always accepts
        // provider-prefixed ids ("custom/x" passes regardless of the catalog,
        // since remapping providers would change who is billed), so only a bare
        // id with no unique basename match in the catalog fails strict validation.
        const badPin = await post("routers/import-router", {
            format: "copilot-model-router-router-profile",
            version: 1,
            exportedAt: new Date().toISOString(),
            router: { version: 1, name: "e2e748-badpin", switching: "manual", routes: [{ name: "lane", models: ["no-such-model-748"] }] },
        });
        assert.equal(badPin.res.status, 400, `bad pin -> 400, got ${badPin.res.status}: ${badPin.text}`);
        assert.equal(badPin.json.code, "pins-unconfirmed");
        assert.equal(typeof badPin.json.error, "string", "the 400 carries a wire message");
        assertNoPathLeak(badPin.text, "the pins-unconfirmed 400 body");

        // A document with no routes fails the router-doc validation.
        const noRoutes = await post("routers/import-router", {
            format: "copilot-model-router-router-profile",
            version: 1,
            exportedAt: new Date().toISOString(),
            router: { version: 1, name: "e2e748-noroutes", switching: "manual", routes: [] },
        });
        assert.equal(noRoutes.res.status, 400, `malformed doc -> 400, got ${noRoutes.res.status}: ${noRoutes.text}`);
        assert.equal(noRoutes.json.code, "invalid-router-doc");
        assertNoPathLeak(noRoutes.text, "the invalid-router-doc 400 body");

        assert.equal((await get("routers")).json.revision, before, "the refused imports wrote nothing");
        const alive = await get("routing");
        assert.equal(alive.res.status, 200, "the server keeps serving after the refused imports");
    })
);

// ---- flow 12: 412 conflict shape on /routers/import-router (#748) -------------
report(
    "12/12 /routers/import-router with a stale baseRevision -> 412 conflict shape; fresh revision lands",
    await check("flow 12 (import 412)", async () => {
        const rev0 = (await get("routers")).json.revision;
        const profile = {
            format: "copilot-model-router-router-profile",
            version: 1,
            exportedAt: new Date().toISOString(),
            router: { version: 1, name: "e2e748-conflict", switching: "manual", routes: [{ name: "lane", models: ["custom/plan"] }] },
        };

        // Stale routers revision -> 412 with the full conflict shape.
        const stale = await post("routers/import-router", { ...profile, baseRevision: `${rev0}deadbeef` });
        assert.equal(stale.res.status, 412, `stale import -> 412, got ${stale.res.status}: ${stale.text}`);
        assert.equal(stale.json.error, REVISION_CONFLICT_ERROR, "the fixed neutral conflict text");
        assert.equal(stale.json.code, "revision-conflict");
        assert.equal(stale.json.conflict, true, "the 412 body flags the conflict");
        assert.equal(stale.json.revision, rev0, "the 412 carries the current routers revision");
        assert.ok(Array.isArray(stale.json.routers), "the 412 carries the routers snapshot");
        assertNoPathLeak(stale.text, "the import 412 body");
        assert.ok(!(await get("routers")).json.routers.some((r) => r.name === "e2e748-conflict"), "the refused import wrote nothing");

        // The same profile with the fresh revision lands through saveRouter.
        const fresh = await post("routers/import-router", { ...profile, baseRevision: rev0 });
        assert.equal(fresh.res.status, 200, `fresh import: ${fresh.text}`);
        assert.equal(fresh.json.router.name, "e2e748-conflict", "the fresh import landed the router");
    })
);

// ---- teardown -----------------------------------------------------------------
clearTimeout(budgetTimer);
await closeServer(entry);
const cleanedUp = await removeTempDir(home);
if (!cleanedUp && existsSync(home)) console.warn(`e2e:errors: warning: temp home still present after cleanup: ${home}`);

const total = 12;
const passed = harness.passed();
if (harness.failures.length) {
    console.error(`e2e:errors: ${passed}/${total} flows pass; ${harness.failures.length} problem(s):`);
    for (const failure of harness.failures) console.error(` - ${failure}`);
    process.exit(1);
}
console.log(`e2e:errors: ok ${passed}/${total}`);

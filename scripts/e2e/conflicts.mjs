// Conflict domain: flow 5 (stale revision -> 412 ClientError, undo without
// backup -> 400) and flow 9 (If-Match style precondition with the *real* stale
// revision, issue #264). Exported as two entry points because flow 9 must run
// after the persistence domain's flow 8, preserving the original suite order.
// Issue #430 split.

import assert from "node:assert/strict";
import { join } from "node:path";
import { ROUTER, removeTempDir } from "./helpers.mjs";

export async function runFlow5(ctx) {
    const { harness, artifacts } = ctx;
    const { post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    // ---- flow 5: stale revision -> 412 ClientError, never a 500 -----------------
    report(
        "5/15 POST with a stale baseRevision -> 412 conflict (no 500, no internals)",
        await check("flow 5", async () => {
            const stale = await post("routing", { roles: { plan: { model: "custom/flash" } }, baseRevision: "stale00000000000" });
            assert.equal(stale.res.status, 412, `expected 412, got ${stale.res.status}: ${stale.text}`);
            assert.equal(stale.json.conflict, true);
            assert.ok(stale.json.revision, "the conflict answer carries the current revision");
            assert.ok(stale.json.routing, "the conflict answer carries the current routing");
            assert.ok(!stale.text.includes(token), "no token leak in the 412 body");
            assertNoPathLeak(stale.text, "the routing 412 body");

            // The routers directory has the same optimistic-concurrency contract.
            const staleRouters = await post("routers/save", { ...ROUTER, name: "e2e-other", baseRevision: "stale11111111111" });
            assert.equal(staleRouters.res.status, 412, `routers stale: ${staleRouters.text}`);
            assert.equal(staleRouters.json.conflict, true);
            assert.ok(Array.isArray(staleRouters.json.routers), "the routers 412 returns the current list");
            assertNoPathLeak(staleRouters.text, "the routers 412 body");

            // Undo with no backup is a curated ClientError (issue #118), not a 500.
            await removeTempDir(join(artifacts, "routing.json.bak"));
            const noUndo = await post("undo", {});
            assert.equal(noUndo.res.status, 400, `undo without a backup: ${noUndo.text}`);
            assert.match(noUndo.json.error, /versión anterior/i, "curated ClientError message");
            assertNoPathLeak(noUndo.text, "the undo 400 body");
        })
    );
}

export async function runFlow9(ctx) {
    const { harness } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    // ---- flow 9: If-Match style precondition on the save endpoint (issue #264) --
    //
    // Flow 5 fired the conflict with a made-up revision. This one uses the *real*
    // revision a client would have been handed, then advances the file out from under
    // it (a second writer), so the stale-revision 412 is proven to be the actual
    // optimistic-concurrency guard rather than a string comparison against garbage.
    report(
        "9/15 412 precondition sobre /routing y /routers/save con la revisión real obsoleta",
        await check("flow 9", async () => {
            // Capture the live revisions exactly as the canvas would.
            const rBefore = await get("routing");
            const routersBefore = await get("routers");
            const liveRoutingRev = rBefore.json.revision;
            const liveRoutersRev = routersBefore.json.revision;
            assert.ok(liveRoutingRev && liveRoutersRev, "both revisions are present before the conflict");

            // A second writer advances routing.json, invalidating liveRoutingRev.
            const secondWriter = await post("routing", { roles: { plan: { model: "custom/flash", effort: "medium" } } });
            assert.equal(secondWriter.res.status, 200, `second writer save: ${secondWriter.text}`);
            assert.notEqual(secondWriter.json.revision, liveRoutingRev, "the revision advanced after the second write");

            // The original client now retries with its (now stale) revision -> 412.
            const stale = await post("routing", { roles: { plan: { model: "custom/plan" } }, baseRevision: liveRoutingRev });
            assert.equal(stale.res.status, 412, `stale routing save: ${stale.res.status}: ${stale.text}`);
            assert.equal(stale.json.conflict, true, "the 412 is flagged as a conflict");
            assert.equal(stale.json.revision, secondWriter.json.revision, "the conflict echoes the current revision");
            assert.ok(stale.json.routing, "the conflict carries the current routing for the client to rebase");
            assert.equal(stale.res.headers.get("cache-control"), "no-store", "the conflict answer is no-store");
            assert.ok(!stale.text.includes(token), "no token leak in the conflict body");
            assertNoPathLeak(stale.text, "the routing 412 body");

            // The same contract over the routers save endpoint.
            const routersSecond = await post("routers/save", { ...ROUTER, name: "e2e-conflict" });
            assert.equal(routersSecond.res.status, 200, `routers second writer: ${routersSecond.text}`);
            assert.notEqual(routersSecond.json.revision, liveRoutersRev, "the routers revision advanced after the second write");
            const routersStale = await post("routers/save", { ...ROUTER, name: "e2e-conflict-2", baseRevision: liveRoutersRev });
            assert.equal(routersStale.res.status, 412, `stale routers save: ${routersStale.res.status}: ${routersStale.text}`);
            assert.equal(routersStale.json.conflict, true, "the routers 412 is flagged as a conflict");
            assert.ok(Array.isArray(routersStale.json.routers), "the routers conflict returns the current list");
            assertNoPathLeak(routersStale.text, "the routers 412 body");

            // And a save that *does* carry the fresh revision succeeds (the guard is
            // the revision, not the endpoint): proves a non-stale If-Match passes.
            const freshRoutersRev = routersSecond.json.revision;
            const okSave = await post("routers/save", { ...ROUTER, name: "e2e-conflict-2", baseRevision: freshRoutersRev });
            assert.equal(okSave.res.status, 200, `non-stale routers save: ${okSave.res.status}: ${okSave.text}`);
        })
    );
}

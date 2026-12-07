// Coverage domain (issue #559): flows 16–18 cover critical server routes not yet
// exercised at the real-HTTP level, and restore state for the post-coverage domain.
//
//   16. Read-path assertions: GET /defaults, GET /data, 404 on unknown paths,
//       vendor path-traversal protection, and the Host-binder guard.
//   17. /routers/delete + /routers/undo cycle: save a second router, confirm it
//       lists; delete with a stale revision -> 412; delete with correct revision ->
//       200 (router gone, undos depth increases); /routers/undo restores it.
//   18. POST /reset: resets routing.json to defaults and advances the revision,
//       then restores the prior state to avoid interfering with post-coverage flows.

import assert from "node:assert/strict";
import http from "node:http";
import { ROUTER } from "./helpers.mjs";

export async function run(ctx) {
    const { harness, routing, home, artifacts, appliedPins } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { base, token } = ctx;

    // ---- flow 16: read paths + guards ------------------------------------------

    report(
        "16/18 GET /defaults (no-store, valid shape) + GET /data (no-store) + guards",
        await check("flow 16", async () => {
            // --- GET /defaults -----------------------------------------------------
            const defs = await get("defaults");
            assert.equal(defs.res.status, 200, `/defaults status ${defs.res.status}: ${defs.text}`);
            assert.equal(defs.res.headers.get("cache-control"), "no-store", "/defaults no-store");
            assert.ok(defs.json, "defaults returns a JSON body");
            assert.ok(defs.json.routing, "/defaults returns a routing object");
            assert.ok(defs.json.routing.version != null, "/defaults has a version");
            assertNoPathLeak(defs.text, "/defaults response");

            // --- GET /data ---------------------------------------------------------
            const data = await get("data");
            assert.equal(data.res.status, 200, `/data status ${data.res.status}: ${data.text}`);
            assert.equal(data.res.headers.get("cache-control"), "no-store", "/data no-store");
            assert.ok(data.json, "/data returns JSON");
            assert.ok(Array.isArray(data.json.rows), "/data rows is an array");
            assertNoPathLeak(data.text, "/data response");

            // --- unknown path -> 404 ------------------------------------------------
            const notFound = await get("nope");
            assert.equal(notFound.res.status, 404, `unknown path returns 404: ${notFound.text}`);
            assert.ok(notFound.json && notFound.json.error, "404 has an error field");
            assertNoPathLeak(notFound.text, "404 response");

            // --- vendor: non-bundled -> 404 -----------------------------------------
            const vendorMissing = await get("vendor/not-bundled.js");
            assert.equal(vendorMissing.res.status, 404, `vendor missing -> 404: ${vendorMissing.text}`);
            assertNoPathLeak(vendorMissing.text, "vendor 404 response");

            // --- vendor: path-traversal attempt -> 404 ------------------------------
            const vendorTraversal = await get("vendor/..%2fsecret.js");
            assert.equal(vendorTraversal.res.status, 404, `vendor traversal -> 404: ${vendorTraversal.text}`);
            assertNoPathLeak(vendorTraversal.text, "vendor traversal 404");

            // --- Host binder guard (raw http request, fetch forbids setting Host) ---
            await new Promise((resolve, reject) => {
                const url = new URL(base);
                const req = http.request({
                    hostname: "127.0.0.1",
                    port: parseInt(url.port, 10),
                    path: "/",
                    method: "GET",
                    headers: { host: "evil.example" },
                }, (res) => {
                    assert.equal(res.statusCode, 403, `Host binder returned ${res.statusCode}`);
                    let buf = "";
                    res.on("data", (c) => { buf += c; });
                    res.on("end", () => {
                        const body = JSON.parse(buf);
                        assert.ok(body.error, "403 body has an error field");
                        resolve();
                    });
                });
                req.on("error", reject);
                req.end();
            });
        })
    );

    // ---- flow 17: /routers/delete + /routers/undo cycle -------------------------

    report(
        "17/18 router save, delete-with-stale(412), delete-ok, /routers/undo restores",
        await check("flow 17", async () => {
            // Build a second router (reusing the same model ids from the stub catalog).
            const secondRouter = {
                version: 1,
                name: "e2e-delete-me",
                switching: "manual",
                routes: [{ name: "temp", models: ["custom/flash"] }],
            };

            // Save the second router.
            const saveOut = await post("routers/save", secondRouter);
            assert.equal(saveOut.res.status, 200, `save 2nd router: ${saveOut.text}`);
            assert.ok(saveOut.json.revision, "save returns revision");
            const rev1 = saveOut.json.revision;

            // Verify it is listed.
            const list1 = await get("routers");
            const names1 = (list1.json.routers ?? []).map((r) => r.name);
            assert.ok(names1.includes("e2e-delete-me"), "second router appears in list");

            // Delete with stale revision -> 412.
            const deleteStale = await post("routers/delete", {
                name: "e2e-delete-me",
                baseRevision: rev1 + "stale",
            });
            assert.equal(deleteStale.res.status, 412, `stale delete -> 412, got ${deleteStale.res.status}: ${deleteStale.text}`);
            assert.ok(deleteStale.json.conflict, "stale delete has conflict flag");
            assert.ok(Array.isArray(deleteStale.json.routers), "stale delete reports routers");

            // Delete with correct revision -> 200, router gone, undos increases.
            const beforeUndo = list1.json.undos ?? 0;
            const deleteOk = await post("routers/delete", { name: "e2e-delete-me", baseRevision: rev1 });
            assert.equal(deleteOk.res.status, 200, `delete-ok: ${deleteOk.text}`);
            const list2 = await get("routers");
            const names2 = (list2.json.routers ?? []).map((r) => r.name);
            assert.ok(!names2.includes("e2e-delete-me"), "router disappeared after delete");
            const afterDeleteUndo = list2.json.undos ?? 0;
            assert.ok(afterDeleteUndo > beforeUndo, `undos increased: ${beforeUndo} -> ${afterDeleteUndo}`);

            // /routers/undo restores the router.
            const undoOut = await post("routers/undo", {});
            assert.equal(undoOut.res.status, 200, `undo: ${undoOut.text}`);
            assert.ok(undoOut.json.applied || undoOut.json.routers, "undo returns result");
            const list3 = await get("routers");
            const names3 = (list3.json.routers ?? []).map((r) => r.name);
            assert.ok(names3.includes("e2e-delete-me"), "router restored after /routers/undo");
        })
    );

    // ---- flow 18: /reset -> undo restores -----------------------------------------

    report(
        "18/18 POST /reset -> 200 (routing reset) + POST /undo restores prior state",
        await check("flow 18", async () => {
            // Capture the current routing state and revision.
            const before = await get("routing");
            assert.equal(before.res.status, 200);
            const savedRouting = before.json.routing;
            const savedRevision = before.json.revision;

            // POST /reset -> 200, revision advanced, routing matches defaults shape.
            const reset = await post("reset", {});
            assert.equal(reset.res.status, 200, `/reset: ${reset.text}`);
            assert.notEqual(reset.json.revision, savedRevision, "/reset advances the revision");
            assert.ok(reset.json.routing, "/reset returns a routing object");
            assert.ok(reset.json.routing.version != null, "/reset routing has version");
            assertNoPathLeak(reset.text, "/reset response");

            // POST /undo restores the pre-reset state (reset pushes an undo snapshot).
            const undoOut = await post("undo", {});
            assert.equal(undoOut.res.status, 200, `undo after reset: ${undoOut.text}`);
            assert.deepEqual(undoOut.json.routing, savedRouting, "undo restored the pre-reset routing");

            // Verify the on-disk state matches the restored routing.
            const after = await get("routing");
            assert.equal(after.res.status, 200);
            assert.deepEqual(after.json.routing, savedRouting, "routing on disk matches pre-reset state");
        })
    );
}
// Router domain: flows 2 (save with token), 3 (config save + apply -> pins)
// and 4 (undo restores the previous state). Issue #430 split.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROUTER } from "./helpers.mjs";

export async function run(ctx) {
    const { harness, home, artifacts, routing, appliedPins } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    // ---- flow 2: POST /routers/save with the token ------------------------------
    report(
        "2/15 POST /routers/save (token) -> 200 and the router lists in GET /routers",
        await check("flow 2", async () => {
            const out = await post("routers/save", ROUTER);
            assert.equal(out.res.status, 200, `save status ${out.res.status}: ${out.text}`);
            assert.equal(out.json.router.name, ROUTER.name);
            assert.ok(out.json.revision, "save returns the new routers revision");

            const list = await get("routers");
            const names = (list.json.routers ?? []).map((r) => r.name);
            assert.ok(names.includes(ROUTER.name), `GET /routers contains ${ROUTER.name}; got ${names.join(", ")}`);

            // Persisted to disk inside the temp home only.
            const onDisk = JSON.parse(await readFile(join(home, "extensions", "model-router", "routers", `${ROUTER.name}.json`), "utf8"));
            assert.equal(onDisk.name, ROUTER.name);

            // The response must not leak the token or any absolute path.
            assert.ok(!out.text.includes(token), "the token never appears in a response body");
            assertNoPathLeak(out.text, "the routers/save 200 body");
        })
    );

    // ---- flow 3: save config + apply router -> pins land in GET /routing --------
    let preApplyRevision;
    report(
        "3/15 POST /routing -> new revision; POST /routers/apply -> GET /routing shows the pins",
        await check("flow 3", async () => {
            // A plain config save (model + effort pins) must bump the revision.
            const before = await get("routing");
            preApplyRevision = before.json.revision;
            const saved = await post("routing", { roles: { plan: { model: "custom/strong", effort: "medium" } } });
            assert.equal(saved.res.status, 200, `routing save: ${saved.text}`);
            assert.notEqual(saved.json.revision, preApplyRevision, "saving changes the revision");
            assert.equal(saved.json.applied, true, "the stub apply hook reports the settings landed");
            assert.equal(saved.json.routing.roles.plan.model, "custom/strong");
            assert.equal(saved.json.routing.roles.plan.effort, "medium");
            assert.equal(
                saved.json.revision,
                await routing.routingRevision(),
                "the 200 carries the revision that is on disk"
            );

            // Applying the router turns its routes into role pins and records the
            // router as activeRouter (issues #119/#121).
            const applied = await post("routers/apply", { name: ROUTER.name });
            assert.equal(applied.res.status, 200, `apply: ${applied.text}`);
            assert.ok(Object.keys(applied.json.matched ?? {}).length, "apply matched at least one route");
            assert.deepEqual(applied.json.unresolved ?? [], [], "every route model resolved against the catalog");

            const after = await get("routing");
            assert.equal(after.res.status, 200);
            assert.equal(after.res.headers.get("cache-control"), "no-store");
            assert.equal(after.json.routing.activeRouter?.name, ROUTER.name, "the applied router is active");
            assert.equal(after.json.routing.roles.plan.model, "custom/plan", "plan pinned by deep-design");
            assert.equal(after.json.routing.roles.plan.effort, "high", "effort pin persisted");
            assert.equal(after.json.routing.roles.execute?.model, "custom/flash", "execute pinned by quick-edit");

            // The pushed subagent settings reflect the same pins (server -> hook).
            const lastPush = appliedPins.at(-1);
            assert.equal(lastPush?.roles?.plan?.model, "custom/plan", "subagent-settings push carries the pins");

            // Disk agrees with what GET /routing reports.
            const disk = JSON.parse(await readFile(join(artifacts, "routing.json"), "utf8"));
            assert.equal(disk.roles.plan.model, "custom/plan");
        })
    );

    // ---- flow 4: undo restores the previous state -------------------------------
    report(
        "4/15 POST /undo restores the state from before the apply",
        await check("flow 4", async () => {
            const out = await post("undo", {});
            assert.equal(out.res.status, 200, `undo: ${out.text}`);
            assert.equal(out.json.routing.roles.plan.model, "custom/strong", "the pin from flow 3's save is back");
            assert.notEqual(out.json.routing.activeRouter?.name, ROUTER.name, "undo rewrote the applied-router snapshot");

            const view = await get("routing");
            assert.equal(view.json.routing.roles.plan.model, "custom/strong", "GET /routing reflects the undo");

            // Undo is a swap: doing it again replays the applied state (single step).
            const redo = await post("undo", {});
            assert.equal(redo.res.status, 200, `second undo: ${redo.text}`);
            assert.equal(redo.json.routing.activeRouter?.name, ROUTER.name, "the swap restores the applied router");
            // Park the file back on the saved (pre-apply) state for the next flows.
            await post("undo", {});
        })
    );
}

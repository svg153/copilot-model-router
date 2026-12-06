// Persistence domain: flow 8 — applied pins survive a server restart, proven by
// booting a SECOND, independent server over the same throwaway COPILOT_HOME
// (issue #264). Returns the restart entry so the orchestrator can close it.
// Issue #430 split.

import assert from "node:assert/strict";
import { ROUTER, STUB_CATALOG } from "./helpers.mjs";

export async function run(ctx) {
    const { harness, startServer } = ctx;
    const { post, check, report } = harness;

    // ---- flow 8: applied pins survive a server restart (issue #264) -------------
    //
    // The first seven flows all run against one long-lived process. This flow proves
    // that what /routers/apply wrote actually landed on disk: it boots a SECOND,
    // independent server over the same throwaway COPILOT_HOME and reads the pins back
    // through it — a real reload of the persisted state, not an in-memory read.
    let restartEntry;
    report(
        "8/11 los pins aplicados sobreviven a un reinicio del servidor (reload desde disco)",
        await check("flow 8", async () => {
            // Park the state on a known save first, then apply the router on top.
            const saved = await post("routing", { roles: { plan: { model: "custom/strong", effort: "low" } } });
            assert.equal(saved.res.status, 200, `pre-restart save: ${saved.text}`);
            const applied = await post("routers/apply", { name: ROUTER.name });
            assert.equal(applied.res.status, 200, `pre-restart apply: ${applied.text}`);
            assert.equal(applied.json.routing.roles.plan.model, "custom/plan", "apply pinned the plan role");

            // A second process sees the same disk: this is the persistence proof.
            restartEntry = await startServer({
                fetchCatalog: async () => STUB_CATALOG,
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                logError: (error) => {
                    harness.failures.push(`unexpected server error logged (restart): ${error?.stack ?? error}`);
                },
            });
            const rebooted = await fetch(`${restartEntry.url}routing`);
            assert.equal(rebooted.status, 200, `GET /routing after restart: ${rebooted.status}`);
            assert.equal(rebooted.headers.get("cache-control"), "no-store", "the rebooted read is no-store");
            const reloaded = await rebooted.json();
            assert.equal(reloaded.routing.roles.plan.model, "custom/plan", "the pin persisted across the restart");
            assert.equal(reloaded.routing.roles.plan.effort, "high", "the effort pin persisted across the restart");
            assert.equal(reloaded.routing.activeRouter?.name, ROUTER.name, "activeRouter persisted across the restart");

            // Undo over the restarted process walks the same on-disk backup, so the
            // restore is a property of the persisted state, not of process memory.
            const undo = await fetch(`${restartEntry.url}undo`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Router-Token": restartEntry.token },
                body: "{}",
            });
            assert.equal(undo.status, 200, `undo after restart: ${undo.status}`);
            const undone = await undo.json();
            assert.equal(undone.routing.roles.plan.model, "custom/strong", "undo over the rebooted process restored the saved pin");

            // Leave the primary process parked on the saved (pre-apply) state again so
            // the disk agrees with the first server's in-memory view for flow 9.
            await post("undo", {});
        })
    );

    return restartEntry;
}

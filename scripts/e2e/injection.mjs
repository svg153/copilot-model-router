// Catalog-injection domain (issue #725): the real-HTTP counterpart of PR #720's
// unit coverage. Issue #710 moved the catalog resolution OUT of the routing
// lock: routes.mjs resolves detectedCatalog() once before withRoutingLock()
// and threads the pre-resolved snapshot into saveRouting/loadRouting/reset/undo
// under the lock, so the extension's catalog loader (real I/O) can never block
// concurrent writers. Unit tests cover the injectable `catalog` parameter of
// routing-persistence.mjs directly; these flows prove the HTTP routes actually
// USE it, over the same loopback server and throwaway COPILOT_HOME as the rest
// of the suite:
//
//   19. Pin validation and healing run against the injected catalog: a bare id
//       the injected catalog cannot confirm is refused (400 pins-unconfirmed)
//       even though the boot-time stub catalog WOULD confirm it, and a bare id
//       only the injected catalog confirms is accepted and healed — and the
//       loader fires exactly once per mutating request (resolved before the
//       lock, injected into every in-lock call, never re-entered).
//   20. No revision-conflict regression: the 412 optimistic-concurrency
//       contract on POST /routing is unchanged while the injected catalog is
//       active, and the conflict body's routing echo comes from the same
//       pre-resolved snapshot (loadRouting(catalog) inside the lock).
//   21. The stale snapshot inside the lock is innocuous: with a call-counting
//       loader whose SECOND resolution would confirm a pin the first cannot, a
//       save is still validated against the single pre-lock snapshot — the
//       verdict cannot flip between resolution and the critical section.
//
// Runs last in the orchestrator: like gaps' flow 13 it temporarily swaps the
// process-wide catalog loader, so it must hold the loader exclusively and
// restore it in a finally.

import assert from "node:assert/strict";
import { STUB_CATALOG } from "./helpers.mjs";

// A catalog that is deliberately disjoint from STUB_CATALOG on bare ids:
//   - "plan" is confirmed by the stub (custom/plan endsWith "/plan") but NOT by
//     this catalog -> a 400 here can only come from the injected catalog.
//   - "solo" is confirmed ONLY by this catalog (injected/solo) -> a 200 healed
//     onto injected/solo can only come from the injected catalog.
const INJECTED_A = {
    providers: [
        {
            id: "injected",
            label: "injected",
            name: "injected",
            models: [
                { id: "injected/solo", label: "Solo", vendor: "injected", tier: "mid" },
                { id: "injected/extra", label: "Extra", vendor: "injected", tier: "cheap" },
            ],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-08T00:00:00.000Z",
};

// The "later" snapshot for flow 21: confirms "ghosty", which snapshot A does
// not. If a route ever re-resolved under the lock (the #710 regression), the
// second resolution would validate the pin against THIS catalog.
const INJECTED_B = {
    providers: [
        {
            id: "injected-b",
            label: "injected-b",
            name: "injected-b",
            models: [
                { id: "injected-b/ghosty", label: "Ghosty", vendor: "injected-b", tier: "mid" },
            ],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-08T00:00:00.000Z",
};

export async function run(ctx) {
    const { harness, routing } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    // ---- flow 19: validation + healing use the injected catalog -------------
    report(
        "19/21 validación y healing con el catálogo pre-resuelto inyectado en las rutas",
        await check("flow 19", async () => {
            let loaderCalls = 0;
            routing.setDefaultCatalogLoader(async () => {
                loaderCalls += 1;
                return INJECTED_A.providers;
            });
            try {
                // A bare id the stub catalog would confirm (custom/plan) but the
                // injected catalog cannot -> only the injected catalog can refuse.
                loaderCalls = 0;
                const refused = await post("routing", { roles: { plan: { model: "plan", effort: "high" } } });
                assert.equal(refused.res.status, 400, `unconfirmed pin under injected catalog: ${refused.res.status}: ${refused.text}`);
                assert.equal(refused.json.code, "pins-unconfirmed", "curated pins-unconfirmed code");
                assertNoPathLeak(refused.text, "the pins-unconfirmed 400 body");
                assert.equal(loaderCalls, 1, "the route resolved the catalog exactly once (before the lock)");

                // A bare id only the injected catalog confirms -> accepted, healed.
                loaderCalls = 0;
                const saved = await post("routing", { roles: { plan: { model: "solo", effort: "high" } } });
                assert.equal(saved.res.status, 200, `injected-catalog pin: ${saved.res.status}: ${saved.text}`);
                assert.equal(saved.json.routing.roles.plan.model, "injected/solo", "healed onto the injected catalog's model");
                assert.equal(loaderCalls, 1, "saveRouting did not re-enter detectedCatalog under the lock");

                // The healed pin is what GET /routing reports too.
                const view = await get("routing");
                assert.equal(view.res.status, 200);
                assert.equal(view.json.routing.roles.plan.model, "injected/solo", "GET /routing agrees");
            } finally {
                routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);
            }
        })
    );

    // ---- flow 20: revision-conflict 412 is unchanged -------------------------
    report(
        "20/21 sin regresión de revision-conflict (412) con el catálogo inyectado activo",
        await check("flow 20", async () => {
            routing.setDefaultCatalogLoader(async () => INJECTED_A.providers);
            try {
                const rBefore = await get("routing");
                assert.equal(rBefore.res.status, 200);
                const liveRoutingRev = rBefore.json.revision;

                // A second writer advances the file, invalidating liveRoutingRev.
                const secondWriter = await post("routing", { roles: { plan: { model: "injected/extra" } } });
                assert.equal(secondWriter.res.status, 200, `second writer: ${secondWriter.text}`);
                assert.notEqual(secondWriter.json.revision, liveRoutingRev, "the revision advanced after the second write");

                // The original client retries with its stale revision -> 412.
                const stale = await post("routing", { roles: { plan: { model: "injected/solo" } }, baseRevision: liveRoutingRev });
                assert.equal(stale.res.status, 412, `stale save: ${stale.res.status}: ${stale.text}`);
                assert.equal(stale.json.conflict, true, "the 412 is flagged as a conflict");
                assert.equal(stale.json.code, "revision-conflict", "stable code");
                assert.equal(stale.json.revision, secondWriter.json.revision, "the conflict echoes the current revision");
                // The 412 body's routing echo comes from loadRouting(catalog) — the
                // same pre-resolved snapshot, so it reflects the injected catalog.
                assert.equal(stale.json.routing.roles.plan.model, "injected/extra", "the echo is the healed on-disk state");
                assert.equal(stale.res.headers.get("cache-control"), "no-store", "the conflict answer is no-store");
                assert.ok(!stale.text.includes(token), "no token leak in the conflict body");
                assertNoPathLeak(stale.text, "the routing 412 body");

                // A save carrying the fresh revision still passes.
                const fresh = await post("routing", { roles: { plan: { model: "injected/solo" } }, baseRevision: secondWriter.json.revision });
                assert.equal(fresh.res.status, 200, `non-stale save: ${fresh.res.status}: ${fresh.text}`);
            } finally {
                routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);
            }
        })
    );

    // ---- flow 21: the stale in-lock snapshot is innocuous ---------------------
    report(
        "21/21 el snapshot pre-resuelto gobierna la validación: una segunda resolución no cambia el veredicto",
        await check("flow 21", async () => {
            // First resolution -> INJECTED_A (cannot confirm "ghosty"); any
            // SECOND resolution -> INJECTED_B (would confirm it). A route that
            // re-resolved inside the lock (#710 regression) would validate the
            // pin against the second snapshot and answer 200.
            let loaderCalls = 0;
            routing.setDefaultCatalogLoader(async () => {
                loaderCalls += 1;
                return loaderCalls === 1 ? INJECTED_A.providers : INJECTED_B.providers;
            });
            try {
                const before = await get("routing");
                assert.equal(before.res.status, 200);
                const revBefore = before.json.revision;

                loaderCalls = 0;
                const verdict = await post("routing", { roles: { plan: { model: "ghosty" } } });
                assert.equal(verdict.res.status, 400, `the pre-lock snapshot must govern validation: ${verdict.res.status}: ${verdict.text}`);
                assert.equal(verdict.json.code, "pins-unconfirmed", "refused by the first (pre-lock) snapshot");
                assert.equal(loaderCalls, 1, "the catalog was resolved exactly once for the whole request");

                // The refused write landed nowhere: same revision, same pin view.
                const after = await get("routing");
                assert.equal(after.res.status, 200);
                assert.equal(after.json.revision, revBefore, "the refused save did not advance the revision");
            } finally {
                routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);
            }
        })
    );
}

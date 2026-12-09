// Metrics LRU domain (issue #822): flow 27 — the real HTTP end-to-end
// coverage for the least-recently-used cap on the per-router metrics map
// (#798, env-overridable since #814 via ROUTER_METRICS_MAX_ROUTERS). The unit
// suite (model-router/test/routing-history-metrics.test.mjs) pins the tracker
// contract against a mocked req/res pair; this flow exercises the same cap
// over the wire against a throwaway second server booted with a tiny cap
// (ROUTER_METRICS_MAX_ROUTERS=3), so more than cap routers land through the
// bulk API and the eviction is observable through GET /routers/metrics:
//
//   A. a bulk import of 4 routers (> cap 3) lands all of them, but the
//      metrics snapshot only carries the newest 3 buckets — the oldest name
//      (first recorded) was evicted, and the totals keep counting every
//      landed import;
//   B. re-importing an evicted router makes its bucket reappear, evicting the
//      current oldest bucket (the cap never grows past its bound);
//   C. the eviction is LRU, not FIFO: touching an older bucket (re-import)
//      refreshes its recency, so the NEXT insertion evicts the genuinely
//      stalest bucket — the touched one survives;
//   D. cleanup: deleting the routers prunes their buckets and the routers
//      store is left exactly as this flow found it.

import assert from "node:assert/strict";
import { closeServer, STUB_CATALOG } from "./helpers.mjs";

const BULK_FORMAT = "copilot-model-router-bulk-router-profile";

/** Tiny per-router cap for this flow — overrides ROUTER_METRICS_MAX_ROUTERS. */
const METRICS_CAP = 3;

const bulkRouter = (name) => ({
    version: 1,
    name,
    switching: "manual",
    routes: [{ name: "lru-route", models: ["custom/plan"] }],
});

const bulkProfile = (routers) => ({
    format: BULK_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    routers,
});

export async function run(ctx) {
    const { harness, startServer } = ctx;
    const { get, check, report, assertNoPathLeak } = harness;

    report(
        "27/27 E2E LRU de /routers/metrics (#822): >cap routers vía bulk, solo buckets dentro del cap, un evictado reaparece al re-crearse y el toque LRU decide quién se evicta",
        await check("flow 27", async () => {
            const storeBefore = (await get("routers")).json.routers.map((r) => r.name);

            // Throwaway server so the metrics map starts empty and the cap is
            // small enough to observe over HTTP. Like flows 24-26 it shares
            // the throwaway COPILOT_HOME; env is restored in the finally and
            // every write is cleaned up below.
            const savedCap = process.env.ROUTER_METRICS_MAX_ROUTERS;
            process.env.ROUTER_METRICS_MAX_ROUTERS = String(METRICS_CAP);
            const entry = await startServer({
                fetchCatalog: async () => STUB_CATALOG,
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                logError: (error) => {
                    throw new Error(`unexpected server error logged: ${error?.stack ?? error}`);
                },
            });
            try {
                const metricsGet = async () => {
                    const res = await fetch(`${entry.url}routers/metrics`, {
                        headers: { "X-Router-Token": entry.token },
                    });
                    const text = await res.text();
                    return { res, text, json: text ? JSON.parse(text) : null };
                };
                const importBulk = async (routers) => {
                    const res = await fetch(`${entry.url}routers/import-bulk`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                        body: JSON.stringify(bulkProfile(routers)),
                    });
                    const text = await res.text();
                    return { res, text, json: text ? JSON.parse(text) : null };
                };

                // ---- A. more routers than the cap: only the newest survive ---
                const created = await importBulk([
                    bulkRouter("e2e-lru-r1"),
                    bulkRouter("e2e-lru-r2"),
                    bulkRouter("e2e-lru-r3"),
                    bulkRouter("e2e-lru-r4"),
                ]);
                assert.equal(created.res.status, 200, `bulk create: ${created.text}`);
                assert.equal(created.json.imported, 4, "all four routers landed");

                const snap = await metricsGet();
                assert.equal(snap.res.status, 200, `metrics: ${snap.text}`);
                assert.equal(snap.res.headers.get("cache-control"), "no-store", "the snapshot leaves no cacheable trace");
                assertNoPathLeak(snap.text, "the metrics 200 body");
                const names = Object.keys(snap.json.metrics.routers);
                assert.equal(names.length, METRICS_CAP, `only ${METRICS_CAP} buckets fit under the cap`);
                assert.ok(!names.includes("e2e-lru-r1"), "the oldest recorded bucket was evicted");
                for (const name of ["e2e-lru-r2", "e2e-lru-r3", "e2e-lru-r4"]) {
                    assert.ok(names.includes(name), `${name} keeps its bucket`);
                    assert.equal(snap.json.metrics.routers[name].importOk, 1);
                }
                assert.equal(snap.json.metrics.totals.importOk, 4, "the totals count every landed import");
                // The routers store itself is not capped — only the metrics map.
                const list = await get("routers");
                for (const name of ["e2e-lru-r1", "e2e-lru-r2", "e2e-lru-r3", "e2e-lru-r4"]) {
                    assert.ok(list.json.routers.some((r) => r.name === name), `${name} exists in the store`);
                }

                // ---- B. an evicted router reappears when re-created -----------
                const r1Again = await importBulk([bulkRouter("e2e-lru-r1")]);
                assert.equal(r1Again.res.status, 200, `re-import r1: ${r1Again.text}`);
                const afterR1 = await metricsGet();
                assert.equal(afterR1.res.status, 200);
                const namesAfterR1 = Object.keys(afterR1.json.metrics.routers);
                assert.equal(namesAfterR1.length, METRICS_CAP, "the cap bound never grows");
                assert.ok(namesAfterR1.includes("e2e-lru-r1"), "the evicted router reappears on re-import");
                assert.ok(!namesAfterR1.includes("e2e-lru-r2"), "the current oldest bucket was evicted instead");
                assert.equal(afterR1.json.metrics.routers["e2e-lru-r1"].importOk, 1, "a fresh bucket starts at 1");

                // ---- C. LRU, not FIFO: touching r3 refreshes its recency -----
                // Order is now r3, r4, r1 (r3 oldest). Touching r3 moves it to
                // the MRU end, so importing r5 evicts r4 — the genuinely
                // stalest bucket — and r3 survives.
                const touched = await importBulk([
                    bulkRouter("e2e-lru-r3"),
                    bulkRouter("e2e-lru-r5"),
                ]);
                assert.equal(touched.res.status, 200, `touch r3 + import r5: ${touched.text}`);
                const afterTouch = await metricsGet();
                assert.equal(afterTouch.res.status, 200);
                const namesAfterTouch = Object.keys(afterTouch.json.metrics.routers);
                assert.equal(namesAfterTouch.length, METRICS_CAP, "still bounded by the cap");
                assert.ok(namesAfterTouch.includes("e2e-lru-r3"), "the touched bucket survived (LRU refresh)");
                assert.ok(!namesAfterTouch.includes("e2e-lru-r4"), "the stalest bucket was evicted");
                assert.ok(namesAfterTouch.includes("e2e-lru-r1") && namesAfterTouch.includes("e2e-lru-r5"));

                // ---- D. cleanup: deletes prune buckets, store untouched -------
                const listNow = await get("routers");
                for (const r of listNow.json.routers) {
                    if (!r.name.startsWith("e2e-lru-")) continue;
                    const gone = await fetch(`${entry.url}routers/delete`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                        body: JSON.stringify({ name: r.name }),
                    });
                    const text = await gone.text();
                    assert.equal(gone.status, 200, `cleanup delete ${r.name}: ${text}`);
                }
                const finalMetrics = await metricsGet();
                for (const name of ["e2e-lru-r1", "e2e-lru-r2", "e2e-lru-r3", "e2e-lru-r4", "e2e-lru-r5"]) {
                    assert.ok(!finalMetrics.json.metrics.routers[name], `deleting pruned ${name}'s bucket`);
                }
                const after = await get("routers");
                assert.deepEqual(after.json.routers.map((r) => r.name), storeBefore, "the store is back to its pre-flow state");
            } finally {
                if (savedCap === undefined) delete process.env.ROUTER_METRICS_MAX_ROUTERS;
                else process.env.ROUTER_METRICS_MAX_ROUTERS = savedCap;
                await closeServer(entry);
            }
        })
    );
}

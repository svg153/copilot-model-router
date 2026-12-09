// Metrics + history domain (issue #803): flow 26 — the real HTTP end-to-end
// coverage for GET /routers/metrics and the append-only routing history
// (#786, PR #797). Issue #898 made the log durable (routing-history.json):
// this flow deletes that file from the shared throwaway home and pins
// ROUTING_HISTORY_MAX_ENTRIES=10 for its throwaway server before boot, so the
// assertions stay exact and the rotation leg stays cheap. The unit suite
// (model-router/test/routing-history-metrics.test.mjs +
// routing-history-persistence.test.mjs) pins the tracker contract against a
// mocked req/res pair; this flow drives the same surface over the wire:
//
//   A. the endpoint is token-guarded: no/invalid X-Router-Token is a 401 with
//      the curated invalid-router-token body (never a 500, never the token),
//      and every reply — 200 included — carries Cache-Control: no-store;
//   B. mutations land coherent counters: save + apply + import-router + undo
//      produce applyOk/importOk/undoOk totals, a per-router bucket for the
//      applied router, undoOk totals-only, per-router buckets summing to the
//      totals, and the history entries in mutation order;
//   C. the history rotates: 15 landed saves past the pinned cap (10) leave
//      exactly 10 entries, all of them the newest ones — the pre-loop entries
//      rotated away — with non-decreasing timestamps;
//   D. cleanup: deleting a router prunes its metrics bucket (#798) and the
//      routers store is left exactly as this flow found it.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { closeServer, STUB_CATALOG } from "./helpers.mjs";

const METRICS_ROUTER = {
    version: 1,
    name: "e2e-metrics-router",
    switching: "manual",
    routes: [{ name: "deep-design", models: ["custom/plan"], effort: "high" }],
};

const ROT_ROUTER = {
    version: 1,
    name: "e2e-rot-router",
    switching: "manual",
    routes: [{ name: "quick-edit", models: ["custom/flash"] }],
};

/** Number of landed saves in the rotation leg (> the pinned HISTORY_MAX). */
const ROTATION_SAVES = 15;
/**
 * Issue #898: the cap this flow pins via ROUTING_HISTORY_MAX_ENTRIES for its
 * throwaway server — the persisted log (persistence/history-store.mjs) keeps
 * at most this many entries, so the rotation leg stays cheap (15 saves) while
 * still crossing the bound.
 */
const HISTORY_MAX = 10;

export async function run(ctx) {
    const { harness, startServer, artifacts } = ctx;
    const { get, check, report, assertNoPathLeak } = harness;

    report(
        "26/26 GET /routers/metrics E2E (#803/#898): 401 sin token, no-store, contadores coherentes tras apply/import/undo, historial persistido y rotación tras el cap fijado",
        await check("flow 26", async () => {
            const storeBefore = (await get("routers")).json.routers.map((r) => r.name);

            // A throwaway server so the history/metrics counters start empty
            // and every assertion is exact. Like flows 24/25 it shares the
            // throwaway COPILOT_HOME; everything it writes is cleaned up below.
            // Issue #898: the durable log lives at routing-history.json — drop
            // whatever earlier flows persisted there so restore() boots empty,
            // and pin a small cap so the rotation leg is 15 saves, not 550.
            await rm(join(artifacts, "routing-history.json"), { force: true });
            await rm(join(artifacts, "routing-history.json.corrupt"), { force: true });
            const prevHistoryCap = process.env.ROUTING_HISTORY_MAX_ENTRIES;
            process.env.ROUTING_HISTORY_MAX_ENTRIES = String(HISTORY_MAX);
            const entry = await startServer({
                fetchCatalog: async () => STUB_CATALOG,
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                logError: (error) => {
                    throw new Error(`unexpected server error logged: ${error?.stack ?? error}`);
                },
            });
            try {
                const metricsGet = async (authToken) => {
                    const res = await fetch(
                        `${entry.url}routers/metrics`,
                        authToken === undefined ? {} : { headers: { "X-Router-Token": authToken } }
                    );
                    const text = await res.text();
                    return { res, text, json: text ? JSON.parse(text) : null };
                };
                const postOn = async (path, body) => {
                    const res = await fetch(`${entry.url}${path}`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                        body: JSON.stringify(body ?? {}),
                    });
                    const text = await res.text();
                    return { res, text, json: text ? JSON.parse(text) : null };
                };

                // ---- A. token guard + no-store ---------------------------------
                const anonymous = await metricsGet();
                assert.equal(anonymous.res.status, 401, `anonymous metrics: ${anonymous.text}`);
                assert.equal(anonymous.json.code, "invalid-router-token", "curated 401 code");
                assert.equal(anonymous.res.headers.get("cache-control"), "no-store", "the 401 keeps no-store");
                assertNoPathLeak(anonymous.text, "the metrics 401 body");

                const wrong = await metricsGet("deadbeefdeadbeef");
                assert.equal(wrong.res.status, 401, "an invalid token is refused too");
                assert.ok(!wrong.text.includes(entry.token), "the 401 body never echoes the real token");

                const snap0 = await metricsGet(entry.token);
                assert.equal(snap0.res.status, 200, `metrics: ${snap0.text}`);
                assert.equal(snap0.res.headers.get("cache-control"), "no-store", "the snapshot leaves no cacheable trace");
                assert.deepEqual(snap0.json.history, [], "a fresh server starts with an empty history");
                assert.deepEqual(snap0.json.metrics.totals, { applyOk: 0, applyFail: 0, importOk: 0, undoOk: 0 });
                assert.deepEqual(snap0.json.metrics.routers, {});
                // Issue #898: the snapshot exposes the persistence state, and
                // the absolute path never leaves the machine-local store.
                assert.deepEqual(snap0.json.persistence, {
                    persisted: true,
                    entries: 0,
                    cap: HISTORY_MAX,
                    file: "routing-history.json",
                });
                assertNoPathLeak(snap0.text, "the metrics 200 body");

                // ---- B. mutations land coherent counters ------------------------
                const saved = await postOn("routers/save", METRICS_ROUTER);
                assert.equal(saved.res.status, 200, `save: ${saved.text}`);

                const applied = await postOn("routers/apply", { name: METRICS_ROUTER.name });
                assert.equal(applied.res.status, 200, `apply: ${applied.text}`);

                // Export the saved router and import it back: the round-trip is
                // a landed import-router mutation (importOk).
                const exported = await get(`routers/export-router?name=${METRICS_ROUTER.name}`);
                assert.equal(exported.res.status, 200, `export: ${exported.text}`);
                const imported = await postOn("routers/import-router", exported.json);
                assert.equal(imported.res.status, 200, `import: ${imported.text}`);
                assert.deepEqual(imported.json.router, exported.json.router, "the import lands the exported router");
                assert.ok(imported.json.revision, "the import returns the new routers revision");

                // Routing undo (restores routing.json) + routers undo (the
                // totals-only undoOk counter).
                const routingUndo = await postOn("undo", {});
                assert.equal(routingUndo.res.status, 200, `routing undo: ${routingUndo.text}`);
                const routersUndo = await postOn("routers/undo", {});
                assert.equal(routersUndo.res.status, 200, `routers undo: ${routersUndo.text}`);

                const snap = await metricsGet(entry.token);
                assert.equal(snap.res.status, 200);
                const { totals, routers } = snap.json.metrics;
                assert.equal(totals.applyOk, 1, "exactly one landed apply");
                assert.equal(totals.importOk, 1, "exactly one landed import");
                assert.equal(totals.undoOk, 1, "exactly one landed routers undo");
                assert.equal(totals.applyFail, 0, "no failed apply was recorded");

                const bucket = routers[METRICS_ROUTER.name];
                assert.ok(bucket, "the applied router has a metrics bucket");
                assert.equal(bucket.applyOk, 1);
                assert.equal(bucket.importOk, 1, "the import records against the same router name");
                assert.ok(!("undoOk" in bucket), "undoOk stays totals-only (no single router identity)");

                // Coherence: the per-router buckets sum to the totals for the
                // per-router kinds — the invariant the spec asks for.
                for (const kind of ["applyOk", "applyFail", "importOk"]) {
                    const sum = Object.values(routers).reduce((acc, b) => acc + (b[kind] ?? 0), 0);
                    assert.equal(sum, totals[kind], `${kind}: per-router buckets sum to the totals`);
                }

                // The history is append-only and ordered by the mutations.
                assert.deepEqual(
                    snap.json.history.map((e) => e.event),
                    ["router-save", "router-apply", "router-import-router", "routing-undo", "router-undo"],
                    "the history holds one entry per landed mutation, in order"
                );
                const applyEntry = snap.json.history.find((e) => e.event === "router-apply");
                assert.equal(applyEntry.router, METRICS_ROUTER.name, "the apply entry names the router");
                for (const e of snap.json.history) {
                    assert.ok(Number.isFinite(Date.parse(e.at)), `history entry has an ISO timestamp: ${e.at}`);
                }

                // ---- C. rotation past the pinned cap (#898) ---------------------
                for (let i = 0; i < ROTATION_SAVES; i += 1) {
                    const out = await postOn("routers/save", ROT_ROUTER);
                    assert.equal(out.res.status, 200, `rotation save ${i}: ${out.text}`);
                }
                const rotated = await metricsGet(entry.token);
                assert.equal(rotated.res.status, 200);
                assert.equal(
                    rotated.json.history.length,
                    HISTORY_MAX,
                    `the history rotated down to the ${HISTORY_MAX}-entry bound`
                );
                assert.ok(
                    rotated.json.history.every((e) => e.event === "router-save" && e.router === ROT_ROUTER.name),
                    "the pre-loop entries rotated away — only the newest saves remain"
                );
                for (let i = 1; i < rotated.json.history.length; i += 1) {
                    assert.ok(
                        rotated.json.history[i].at >= rotated.json.history[i - 1].at,
                        "history timestamps never go backwards"
                    );
                }

                // ---- D. cleanup: delete prunes buckets, store untouched ---------
                const deleted = await postOn("routers/delete", { name: ROT_ROUTER.name });
                assert.equal(deleted.res.status, 200, `delete: ${deleted.text}`);
                const finalMetrics = await metricsGet(entry.token);
                assert.ok(
                    !finalMetrics.json.metrics.routers[ROT_ROUTER.name],
                    "deleting the router pruned its metrics bucket (#798)"
                );

                // Leave the store exactly as this flow found it: /routers/undo
                // may have retired the metrics router already, but never rely
                // on snapshot semantics — remove whatever this flow created.
                const list = await get("routers");
                for (const name of [METRICS_ROUTER.name, ROT_ROUTER.name]) {
                    if (list.json.routers.some((r) => r.name === name)) {
                        const gone = await postOn("routers/delete", { name });
                        assert.equal(gone.res.status, 200, `cleanup delete ${name}: ${gone.text}`);
                    }
                }
                const after = await get("routers");
                assert.deepEqual(after.json.routers.map((r) => r.name), storeBefore, "the store is back to its pre-flow state");

                // Issue #898: leave no durable log behind for other flows.
                await rm(join(artifacts, "routing-history.json"), { force: true });
                await rm(join(artifacts, "routing-history.json.corrupt"), { force: true });
            } finally {
                if (prevHistoryCap === undefined) {
                    delete process.env.ROUTING_HISTORY_MAX_ENTRIES;
                } else {
                    process.env.ROUTING_HISTORY_MAX_ENTRIES = prevHistoryCap;
                }
                await closeServer(entry);
            }
        })
    );
}

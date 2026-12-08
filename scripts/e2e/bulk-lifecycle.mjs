// Bulk lifecycle domain (issue #802): flow 25 — the real HTTP end-to-end
// lifecycle for bulk routers over the loopback server. Flow 23 (#750) pins the
// export/import round-trip and its validation contracts; this flow walks the
// user-facing lifecycle and the DoS caps the unit suites cannot reach over the
// wire:
//
//   A. bulk import CREATES several routers in one POST /routers/import-bulk;
//   B. a second bulk import UPDATES an existing router in place (upsert);
//   C. /routers/apply lands the imported model pin (catalog-validated) and
//      POST /undo restores the exact pre-apply routing;
//   D. /routers/delete removes an imported router and /routers/undo brings it
//      back — the bulk-created routers leave the store exactly as before;
//   E. the bulk_cap item limit (ROUTER_BULK_IMPORT_MAX_ITEMS, resolved per
//      request) answers a curated 400 "bulk-router-profile-too-many-items"
//      with nothing written;
//   F. MAX_BODY_BYTES coherence (#791): a bulk payload above the 256 KiB HTTP
//      body limit fails safely as a client error (never a 500, no write) —
//      over HTTP readBody rejects before the 2 MiB bulk payload cap can fire;
//   G. the POST rate limiter (#751) gates bulk writes over real HTTP: with a
//      budget of 1 the second POST /routers/import-bulk answers 429 +
//      Retry-After + no-store with the sanitized wire text (issue #801
//      contract), while the first passes the gate.
//
// Like flow 24 (rate-limit.mjs) the 429 leg boots a throwaway second server
// and flips ROUTER_RATE_LIMIT_PER_MIN, restored in a finally so no other
// domain sees it. The item-cap leg flips ROUTER_BULK_IMPORT_MAX_ITEMS the same
// way (resolveBulkImportCaps reads it per request). Nothing here depends on
// state left by other flows, and everything it changes is restored.

import assert from "node:assert/strict";
import { closeServer, STUB_CATALOG } from "./helpers.mjs";

const BULK_FORMAT = "copilot-model-router-bulk-router-profile";

const bulkRouter = (name, models) => ({
    version: 1,
    name,
    switching: "manual",
    routes: [{ name: "bulk-route", models }],
});

const bulkProfile = (routers) => ({
    format: BULK_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    routers,
});

export async function run(ctx) {
    const { harness, startServer } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { base, token } = ctx;

    report(
        "25/25 ciclo de vida bulk E2E (#802): crear/actualizar vía import-bulk, apply+undo con pin del catálogo, delete+undo, caps bulk_cap y MAX_BODY_BYTES, y 429 en escrituras bulk",
        await check("flow 25", async () => {
            // ---- A. Bulk import CREATES routers -------------------------------
            const pre = await get("routers");
            const storeBefore = pre.json.routers.map((r) => r.name);
            const created = await post("routers/import-bulk", bulkProfile([
                bulkRouter("e2e-bulk-alpha", ["custom/plan"]),
                bulkRouter("e2e-bulk-beta", ["custom/flash"]),
            ]));
            assert.equal(created.res.status, 200, `bulk create: ${created.text}`);
            assert.equal(created.json.imported, 2);
            assert.ok(created.json.revision, "the bulk create returns the new routers revision");
            let list = await get("routers");
            let names = list.json.routers.map((r) => r.name);
            assert.ok(names.includes("e2e-bulk-alpha"), "alpha shows up in GET /routers");
            assert.ok(names.includes("e2e-bulk-beta"), "beta shows up in GET /routers");
            const namesAfterCreate = names.slice();

            // ---- B. Bulk import UPDATES in place (upsert contract) ------------
            const updated = await post("routers/import-bulk", bulkProfile([
                bulkRouter("e2e-bulk-alpha", ["other/big"]),
            ]));
            assert.equal(updated.res.status, 200, `bulk update: ${updated.text}`);
            assert.equal(updated.json.imported, 1);
            list = await get("routers");
            names = list.json.routers.map((r) => r.name);
            assert.deepEqual(names, namesAfterCreate, "the update adds no router and deletes none");
            const alphaText = JSON.stringify(list.json.routers.find((r) => r.name === "e2e-bulk-alpha"));
            assert.ok(alphaText.includes("other/big"), "the updated pin replaced the old one");
            assert.ok(!alphaText.includes("custom/plan"), "the old pin is gone after the in-place update");

            // ---- C. apply lands the imported pin; undo restores ---------------
            // "other/big" belongs to the second stub provider, so no other flow
            // can have left it in routing.json — a safe marker for the diff.
            const routingBefore = (await get("routing")).json.routing;
            const applied = await post("routers/apply", { name: "e2e-bulk-alpha" });
            assert.equal(applied.res.status, 200, `bulk apply: ${applied.text}`);
            const appliedText = JSON.stringify((await get("routing")).json.routing);
            assert.ok(appliedText.includes("other/big"), "the catalog-validated pin lands via apply");
            const undone = await post("undo", {});
            assert.equal(undone.res.status, 200, `undo: ${undone.text}`);
            assert.deepEqual(undone.json.routing, routingBefore, "undo restores the exact pre-apply routing");

            // ---- D. delete + undo bring the imported routers back -------------
            const deleted = await post("routers/delete", { name: "e2e-bulk-alpha" });
            assert.equal(deleted.res.status, 200, `delete: ${deleted.text}`);
            list = await get("routers");
            assert.ok(!list.json.routers.some((r) => r.name === "e2e-bulk-alpha"), "alpha is gone after delete");
            const undeleted = await post("routers/undo", {});
            assert.equal(undeleted.res.status, 200, `routers undo: ${undeleted.text}`);
            list = await get("routers");
            assert.ok(list.json.routers.some((r) => r.name === "e2e-bulk-alpha"), "undo resurrects alpha");

            // Leave the store exactly as this flow found it: remove both bulk
            // routers (each delete is one undo level; the content match is the
            // invariant later flows rely on, not the stack depth).
            for (const name of ["e2e-bulk-alpha", "e2e-bulk-beta"]) {
                const gone = await post("routers/delete", { name });
                assert.equal(gone.res.status, 200, `cleanup delete ${name}: ${gone.text}`);
            }
            list = await get("routers");
            assert.deepEqual(list.json.routers.map((r) => r.name), storeBefore, "the store is back to its pre-flow state");

            // ---- E. bulk_cap item limit over HTTP (env-configurable) ----------
            const savedItems = process.env.ROUTER_BULK_IMPORT_MAX_ITEMS;
            process.env.ROUTER_BULK_IMPORT_MAX_ITEMS = "2";
            try {
                const capped = await post("routers/import-bulk", bulkProfile([
                    bulkRouter("e2e-bulk-alpha", ["custom/plan"]),
                    bulkRouter("e2e-bulk-beta", ["custom/flash"]),
                    bulkRouter("e2e-bulk-gamma", ["custom/strong"]),
                ]));
                assert.equal(capped.res.status, 400, `capped bulk import: ${capped.text}`);
                assert.equal(capped.json.code, "bulk-router-profile-too-many-items");
                assert.ok(!capped.text.includes("e2e-bulk-gamma"), "the rejected envelope is never echoed");
                const unchanged = await get("routers");
                assert.deepEqual(unchanged.json.routers.map((r) => r.name), storeBefore, "the capped import wrote nothing");
                assertNoPathLeak(capped.text, "the too-many-items 400 body");
            } finally {
                if (savedItems === undefined) delete process.env.ROUTER_BULK_IMPORT_MAX_ITEMS;
                else process.env.ROUTER_BULK_IMPORT_MAX_ITEMS = savedItems;
            }

            // ---- F. MAX_BODY_BYTES is the effective HTTP cap (#791) -----------
            // The 2 MiB bulk payload cap can never fire over HTTP: readBody
            // rejects anything above MAX_BODY_BYTES (256 KiB) first. The
            // oversized envelope must fail as a client error — never a 500 —
            // and the server keeps answering with nothing written.
            const oversized = JSON.stringify({
                ...bulkProfile([bulkRouter("e2e-bulk-alpha", ["custom/plan"])]),
                padding: "x".repeat(300 * 1024),
            });
            let oversizedStatus = null;
            let oversizedCode = null;
            try {
                const res = await fetch(`${base}routers/import-bulk`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Router-Token": token },
                    body: oversized,
                });
                oversizedStatus = res.status;
                const text = await res.text();
                oversizedCode = text ? JSON.parse(text).code : null;
            } catch {
                oversizedStatus = "connection-refused"; // expected shape: the socket was destroyed
            }
            assert.notEqual(oversizedStatus, 500, `oversized bulk body must never answer 500, got ${oversizedStatus}`);
            if (oversizedStatus !== "connection-refused") {
                assert.equal(oversizedStatus, 400, `oversized bulk body: curated client error, got ${oversizedStatus}`);
                assert.equal(oversizedCode, "body-too-large", "readBody's curated code wins over the bulk payload cap");
            }
            const alive = await get("routers");
            assert.equal(alive.res.status, 200, "the server still answers after the oversized bulk request");
            assert.deepEqual(alive.json.routers.map((r) => r.name), storeBefore, "the oversized bulk import never landed");

            // ---- G. the POST rate limiter gates bulk writes (429) -------------
            const savedLimit = process.env.ROUTER_RATE_LIMIT_PER_MIN;
            process.env.ROUTER_RATE_LIMIT_PER_MIN = "1";
            const entry = await startServer({
                fetchCatalog: async () => STUB_CATALOG,
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                // Rate-limit replies are handled responses, never unexpected
                // errors; anything logged here would mean a regression.
                logError: () => {
                    throw new Error("unexpected server error logged during the bulk 429 flow");
                },
            });
            try {
                const hammer = async () => {
                    // A bad-format envelope passes the gate and answers a
                    // curated 400 WITHOUT writing anything — the cleanest
                    // proof the request reached route dispatch.
                    const res = await fetch(`${entry.url}routers/import-bulk`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                        body: JSON.stringify({ format: "not-a-bulk-profile" }),
                    });
                    const text = await res.text();
                    return { res, text, json: text ? JSON.parse(text) : null };
                };

                // Budget of 1: the first POST consumes it (curated 400, gate passed).
                const first = await hammer();
                assert.notEqual(first.res.status, 429, "the first POST inside the window is allowed");
                assert.ok(first.res.status < 500, `first bulk POST is healthy, got ${first.res.status}: ${first.text}`);

                // The second POST: the budget is spent -> sanitized 429.
                const denied = await hammer();
                assert.equal(denied.res.status, 429, `second bulk POST must be refused, got ${denied.res.status}: ${denied.text}`);
                const retryAfter = Number(denied.res.headers.get("retry-after"));
                assert.ok(
                    Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60,
                    `Retry-After is a positive seconds value within the window, got ${denied.res.headers.get("retry-after")}`
                );
                assert.equal(denied.res.headers.get("cache-control"), "no-store", "the 429 keeps no-store");
                assert.equal(denied.json.error, "Too many requests; slow down and retry.", "curated 429 message");
                assert.ok(!denied.text.includes(entry.token), "the 429 body never leaks the token");
                assertNoPathLeak(denied.text, "the bulk 429 body");
            } finally {
                if (savedLimit === undefined) delete process.env.ROUTER_RATE_LIMIT_PER_MIN;
                else process.env.ROUTER_RATE_LIMIT_PER_MIN = savedLimit;
                await closeServer(entry);
            }
        })
    );
}

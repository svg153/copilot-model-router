// Bulk-profile domain: flow 23 (issue #750) — bulk export/import of routers
// with selection. Export ships a strict-whitelist, secret-free bulk document
// for the selected routers; import validates the whole document BEFORE any
// write (all-or-nothing), reports per-item machine codes, and lands the write
// behind the usual undo/412 contract.

import assert from "node:assert/strict";
import { ROUTER } from "./helpers.mjs";

const BULK_FORMAT = "copilot-model-router-bulk-router-profile";
const SECOND = {
    version: 1,
    name: "e2e-demo-2",
    switching: "auto",
    routes: [{ name: "quick-bulk", models: ["custom/flash"] }],
};

export async function run(ctx) {
    const { harness, routing } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    // ---- flow 23: GET /routers/export-bulk + POST /routers/import-bulk ------
    report(
        "23/23 bulk export/import round-trip with all-or-nothing validation",
        await check("flow 23", async () => {
            // A second router so the selection covers more than one document.
            const saved = await post("routers/save", SECOND);
            assert.equal(saved.res.status, 200, `save second router: ${saved.text}`);

            // Export the selected routers: bulk format, no-store, no leaks.
            const exported = await get(`routers/export-bulk?name=${ROUTER.name}&name=${SECOND.name}`);
            assert.equal(exported.res.status, 200, `bulk export: ${exported.text}`);
            assert.equal(exported.res.headers.get("cache-control"), "no-store");
            const profile = exported.json;
            assert.equal(profile.format, BULK_FORMAT);
            assert.equal(profile.version, 1);
            assert.ok(typeof profile.exportedAt === "string" && profile.exportedAt);
            assert.deepEqual(profile.routers.map((r) => r.name), [ROUTER.name, SECOND.name]);
            assert.ok(!exported.text.includes(token), "the token never appears in the bulk export body");
            assertNoPathLeak(exported.text, "the routers/export-bulk 200 body");
            const secretish = [...new Set(
                (exported.text.match(/"[a-z0-9_-]*(secret|token|api[-_]?key|password|credential)[a-z0-9_-]*"\s*:/gi) ?? [])
            )];
            assert.deepEqual(secretish, [], `bulk export must not expose secret-like keys, got: ${secretish.join(", ")}`);

            // Round-trip: the exported bulk document imports back cleanly.
            const imported = await post("routers/import-bulk", profile);
            assert.equal(imported.res.status, 200, `bulk import: ${imported.text}`);
            assert.equal(imported.json.imported, 2);
            assert.deepEqual(imported.json.results, [
                { name: ROUTER.name, ok: true },
                { name: SECOND.name, ok: true },
            ]);
            assert.ok(imported.json.revision, "bulk import returns the new routers revision");
            assert.equal(
                imported.json.revision,
                await routing.routersRevision(),
                "the 200 carries the revision that is on disk"
            );
            assertNoPathLeak(imported.text, "the routers/import-bulk 200 body");

            // An #736 single-router profile is not a bulk document: curated 400
            // on both endpoints (the formats never cross-import).
            const single = await get(`routers/export-router?name=${ROUTER.name}`);
            const wrongWay = await post("routers/import-bulk", single.json);
            assert.equal(wrongWay.res.status, 400);
            assert.equal(wrongWay.json.code, "bulk-router-profile-bad-format");
            const wrongWayBack = await post("routers/import-router", profile);
            assert.equal(wrongWayBack.res.status, 400);
            assert.equal(wrongWayBack.json.code, "router-profile-bad-format");

            // A version payload is never echoed either (issue #705 pattern).
            const badVersion = JSON.parse(JSON.stringify(profile));
            badVersion.version = "9999-injected";
            const versioned = await post("routers/import-bulk", badVersion);
            assert.equal(versioned.res.status, 400);
            assert.equal(versioned.json.code, "bulk-router-profile-bad-version");
            assert.ok(!versioned.text.includes("9999-injected"), "raw version must never be echoed");

            // A bulk document without routers answers a curated 400.
            const empty = JSON.parse(JSON.stringify(profile));
            empty.routers = [];
            const missing = await post("routers/import-bulk", empty);
            assert.equal(missing.res.status, 400);
            assert.equal(missing.json.code, "bulk-router-profile-missing-routers");

            // All-or-nothing: one invalid pin cancels the whole import with a
            // per-item report; the routers list on disk is untouched.
            const before = await get("routers");
            const poisoned = JSON.parse(JSON.stringify(profile));
            poisoned.routers[1].routes = [{ name: "ghost", models: ["phantom-model"] }];
            const invalid = await post("routers/import-bulk", poisoned);
            assert.equal(invalid.res.status, 400);
            assert.equal(invalid.json.code, "bulk-router-profile-invalid-items");
            assert.ok(Array.isArray(invalid.json.items) && invalid.json.items.length === 2);
            assert.equal(invalid.json.items[0].ok, true);
            assert.equal(invalid.json.items[1].ok, false);
            assert.equal(invalid.json.items[1].name, SECOND.name);
            assert.equal(invalid.json.items[1].code, "pins-unconfirmed");
            const after = await get("routers");
            assert.deepEqual(after.json.routers, before.json.routers, "no router may be written when validation fails");
            assertNoPathLeak(invalid.text, "the routers/import-bulk 400 body");

            // An injected secret inside an item is an unknown field: the report
            // carries only machine codes and never echoes the value back.
            const injected = JSON.parse(JSON.stringify(profile));
            injected.routers[0].token = "ghp_E2EINJECTED000";
            const rejected = await post("routers/import-bulk", injected);
            assert.equal(rejected.res.status, 400);
            assert.equal(rejected.json.code, "bulk-router-profile-invalid-items");
            assert.equal(rejected.json.items[0].code, "router-profile-unknown-fields");
            assert.ok(!rejected.text.includes("ghp_E2EINJECTED000"), "injected secret must never be echoed");

            // Export guards: no selection and unsafe names answer curated 400s.
            const noNames = await get("routers/export-bulk");
            assert.equal(noNames.res.status, 400);
            assert.equal(noNames.json.code, "bulk-router-profile-missing-routers");
            const unsafe = await get(`routers/export-bulk?name=${encodeURIComponent("../escape")}`);
            assert.equal(unsafe.res.status, 400);
            assert.equal(unsafe.json.code, "invalid-router-name");
            assert.ok(!unsafe.text.includes("../escape"), "the raw unsafe name is never echoed");

            // Stale baseRevision: the 412 precondition contract applies to
            // bulk imports exactly like every other routers write.
            const stale = await post("routers/import-bulk", { ...profile, baseRevision: "0".repeat(64) });
            assert.equal(stale.res.status, 412);
            assert.equal(stale.json.code, "revision-conflict");
        })
    );
}

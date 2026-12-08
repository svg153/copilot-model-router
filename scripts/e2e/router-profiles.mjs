// Router-profile domain: flow 22 (issue #736) — single-router export/import
// over HTTP. Export ships a strict-whitelist, secret-free profile; import
// validates it strictly (format, version, unknown fields, injected secrets,
// unresolvable pins) and lands the write behind the usual undo/412 contract.

import assert from "node:assert/strict";
import { ROUTER } from "./helpers.mjs";

const ROUTER_PROFILE_FORMAT = "copilot-model-router-router-profile";

export async function run(ctx) {
    const { harness, routing } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    // ---- flow 22: GET /routers/export-router + POST /routers/import-router ---
    report(
        "22/22 single-router export/import round-trip with strict validation",
        await check("flow 22", async () => {
            // Export the fixture router: whitelisted fields, no-store, no leaks.
            const exported = await get(`routers/export-router?name=${ROUTER.name}`);
            assert.equal(exported.res.status, 200, `export: ${exported.text}`);
            assert.equal(exported.res.headers.get("cache-control"), "no-store");
            const profile = exported.json;
            assert.equal(profile.format, ROUTER_PROFILE_FORMAT);
            assert.equal(profile.version, 1);
            assert.ok(typeof profile.exportedAt === "string" && profile.exportedAt);
            assert.equal(profile.router.name, ROUTER.name);
            assert.deepEqual(profile.router.routes, [
                { name: "deep-design", models: ["custom/plan"], effort: "high", enforcement: "preferred" },
                { name: "quick-edit", models: ["custom/flash"], enforcement: "preferred" },
            ]);
            assert.ok(!exported.text.includes(token), "the token never appears in the export body");
            assertNoPathLeak(exported.text, "the routers/export-router 200 body");
            const secretish = [...new Set(
                (exported.text.match(/"[a-z0-9_-]*(secret|token|api[-_]?key|password|credential)[a-z0-9_-]*"\s*:/gi) ?? [])
            )];
            assert.deepEqual(secretish, [], `export must not expose secret-like keys, got: ${secretish.join(", ")}`);

            // Round-trip: the exported profile imports back cleanly.
            const imported = await post("routers/import-router", profile);
            assert.equal(imported.res.status, 200, `import: ${imported.text}`);
            assert.deepEqual(imported.json.router, profile.router);
            assert.ok(imported.json.revision, "import returns the new routers revision");
            assert.equal(
                imported.json.revision,
                await routing.routersRevision(),
                "the 200 carries the revision that is on disk"
            );
            assertNoPathLeak(imported.text, "the routers/import-router 200 body");

            // A #642 whole-profile export is not a router profile: curated 400.
            const whole = await post("routers/import-router", {
                format: "copilot-model-router-profile",
                version: 1,
                exportedAt: profile.exportedAt,
                routing: { version: 1, roles: {} },
                routers: [],
            });
            assert.equal(whole.res.status, 400);
            assert.equal(whole.json.code, "router-profile-bad-format");

            // An injected secret inside the router document is an unknown field:
            // curated 400 that never echoes the value back.
            const injected = JSON.parse(JSON.stringify(profile));
            injected.router.token = "ghp_E2EINJECTED000";
            const rejected = await post("routers/import-router", injected);
            assert.equal(rejected.res.status, 400);
            assert.equal(rejected.json.code, "router-profile-unknown-fields");
            assert.ok(!rejected.text.includes("ghp_E2EINJECTED000"), "injected secret must never be echoed");

            // A version payload is never echoed either (issue #705 pattern).
            const badVersion = JSON.parse(JSON.stringify(profile));
            badVersion.version = "9999-injected";
            const versioned = await post("routers/import-router", badVersion);
            assert.equal(versioned.res.status, 400);
            assert.equal(versioned.json.code, "router-profile-bad-version");
            assert.ok(!versioned.text.includes("9999-injected"), "raw version must never be echoed");

            // Unknown routers answer a curated 400, never a 500.
            const missing = await get("routers/export-router?name=no-such-router");
            assert.equal(missing.res.status, 400);
            assert.equal(missing.json.code, "router-not-found");
        })
    );
}

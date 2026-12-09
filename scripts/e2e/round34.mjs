// Round-34 domain (issue #900): e2e coverage for the round-34 features over
// real HTTP — flows 33-35:
//
//   33. GET /routers/drift (issue #878): the stale-model-id contract (a
//       provider-qualified pin the catalog can no longer confirm is reported
//       per field/route/reason), the TTL cache (a second poll is served
//       fromCache with the same checkedAt), ?force=1 (bypasses the cache; an
//       emptied catalog is a strict no-op — checked:false), and the per-route
//       rate-limit gate over a throwaway server (budget 2 -> real 429 +
//       Retry-After + RateLimit-* + no-store).
//   34. Forced failover decide (issues #838/#875/#876/#889): routerDecide
//       runs in-process against the e2e COPILOT_HOME with a scripted agent —
//       the primary pin throws 503, the first alternate answers — and the
//       result plus the canvas (GET / BOOT.failoverTrail) both expose
//       servedBy/fallbackUsed. The SDK is stubbed via the shared
//       test/workflow-hooks.mjs resolve hook (no external dependencies).
//   35. Round-34 journey: save router -> apply -> pins land -> stale-revision
//       412 -> catalog partition -> undo restores -> delete leaves the store
//       exactly as it was found.
//
// Like the other domains it runs before injection (which holds the catalog
// loader exclusively): flow 33 briefly swaps the default catalog loader and
// flow 34 boots no extra server beyond the throwaway rate-limit one; both
// restore everything in finally and leave the routers store as they found it.

import assert from "node:assert/strict";
import * as module from "node:module";
import { createRouteRateLimiter } from "../../model-router/server/http.mjs";
import { resolve as stubExtensionSdk } from "../../model-router/test/workflow-hooks.mjs";
import { STUB_CATALOG, closeServer } from "./helpers.mjs";

// Short window for the injected per-route limiter (same pattern as
// scripts/e2e/rate-limit.mjs): short enough to stay deterministic, long
// enough that the three drift GETs cannot race the expiry between requests.
const SHORT_WINDOW_MS = 1_200;

export async function run(ctx) {
    await runDrift(ctx);
    await runFailoverDecide(ctx);
    await runJourney(ctx);
}

// ---- flow 33: GET /routers/drift contract + cache + force + rate limit -----
async function runDrift(ctx) {
    const { harness, routing, startServer } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;

    report(
        "33/35 GET /routers/drift: contrato de ids obsoletos, caché TTL, ?force=1 y rate-limit por ruta (issues #878/#900)",
        await check("flow 33", async () => {
            // A router whose qualified pins the stub catalog cannot confirm:
            // provider-qualified ids always pass the save validation (billing
            // identity), so the drift is only detectable after the fact.
            const saved = await post("routers/save", {
                version: 1,
                name: "e2e-drift",
                switching: "manual",
                routes: [{ name: "execute", models: ["custom/plan", "custom/retired"] }],
                fallbackOrder: ["custom/gone"],
            });
            assert.equal(saved.res.status, 200, `routers/save e2e-drift: ${saved.text}`);

            try {
                // The module-level TTL cache is shared process-wide: drop it so
                // the first poll of this run is a real check.
                routing.resetRouterDriftCache();

                const first = await get("routers/drift");
                assert.equal(first.res.status, 200, `GET /routers/drift: ${first.res.status}: ${first.text}`);
                assert.equal(first.res.headers.get("cache-control"), "no-store", "the drift answer is no-store");
                assert.equal(first.json.checked, true, "the stub catalog is non-empty, so the check ran");
                assert.equal(first.json.fromCache, false, "the first poll is a real check");
                assert.ok(Number.isFinite(first.json.checkedAt), "checkedAt is a timestamp");
                const drifted = first.json.stale.find((entry) => entry.name === "e2e-drift");
                assert.ok(drifted, "the drifted router is reported");
                const entries = drifted.staleIds.map((e) => `${e.id}|${e.field}|${e.route}|${e.reason}`);
                assert.ok(entries.includes("custom/retired|models|execute|unknown"), `stale route pin reported: ${entries}`);
                assert.ok(entries.includes("custom/gone|fallbackOrder|null|unknown"), `stale fallbackOrder reported: ${entries}`);
                assertNoPathLeak(first.text, "the drift body");

                // TTL cache: a second poll inside ROUTER_DRIFT_TTL_MS is served
                // fromCache with the very same checkedAt (no re-read).
                const second = await get("routers/drift");
                assert.equal(second.json.fromCache, true, "the second poll hits the TTL cache");
                assert.equal(second.json.checkedAt, first.json.checkedAt, "the cached answer keeps its checkedAt");

                // ?force=1 bypasses the cache. With the catalog loader
                // temporarily emptied the re-check is a strict no-op:
                // checked:false and no stale entries — never a false alarm.
                routing.setDefaultCatalogLoader(async () => []);
                try {
                    const cached = await get("routers/drift");
                    assert.equal(cached.json.fromCache, true, "without force the cache still serves");
                    const forced = await get("routers/drift?force=1");
                    assert.equal(forced.json.fromCache, false, "force=1 bypasses the TTL cache");
                    assert.equal(forced.json.checked, false, "an empty catalog is a strict no-op");
                    assert.deepEqual(forced.json.stale, [], "nothing is reported when nothing can be confirmed");
                } finally {
                    routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);
                    routing.resetRouterDriftCache();
                }

                // Per-route budget over real HTTP: a throwaway server whose
                // route limiter gives /routers/drift a budget of 2 — the third
                // GET is a sanitized 429 + Retry-After + RateLimit-* + no-store.
                const entry = await startServer({
                    fetchCatalog: async () => STUB_CATALOG,
                    fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                    applySubagentSettings: async () => true,
                    logError: () => {
                        throw new Error("unexpected server error logged during the drift flow");
                    },
                    routeRateLimiter: createRouteRateLimiter({
                        limits: { "/routers/drift": 2 },
                        windowMs: SHORT_WINDOW_MS,
                    }),
                });
                try {
                    for (let i = 0; i < 2; i += 1) {
                        const allowed = await fetch(`${entry.url}routers/drift`);
                        const allowedText = await allowed.text();
                        assert.notEqual(allowed.status, 429, `allowed drift GET ${i + 1}: ${allowed.status}: ${allowedText}`);
                        assert.ok(allowed.status < 500, `allowed drift GET ${i + 1} is healthy, got ${allowed.status}`);
                        // Issue #815: the allowed GETs already carry the
                        // RateLimit-* pair the denied one echoes.
                        assert.equal(allowed.headers.get("ratelimit-limit"), "2", "passing answers carry RateLimit-Limit");
                    }
                    const denied = await fetch(`${entry.url}routers/drift`);
                    const deniedText = await denied.text();
                    assert.equal(denied.status, 429, `third drift GET inside the budget: ${denied.status}: ${deniedText}`);
                    assert.match(deniedText, /Too many requests/, "the 429 body is the fixed neutral text");
                    const retryAfter = Number(denied.headers.get("retry-after"));
                    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `positive Retry-After, got ${retryAfter}`);
                    assert.equal(denied.headers.get("ratelimit-limit"), "2", "the 429 carries RateLimit-Limit");
                    assert.equal(denied.headers.get("cache-control"), "no-store", "the 429 is no-store");
                    assertNoPathLeak(deniedText, "the drift 429 body");
                } finally {
                    await closeServer(entry);
                }
            } finally {
                // Leave the routers store exactly as it was found (no undo —
                // the delete IS the restore; an undo would replay the save).
                const removed = await post("routers/delete", { name: "e2e-drift" });
                assert.equal(removed.res.status, 200, `cleanup delete: ${removed.text}`);
                routing.resetRouterDriftCache();
            }
        })
    );
}

// ---- flow 34: forced failover decide exposes servedBy/fallbackUsed ---------
async function runFailoverDecide(ctx) {
    const { harness } = ctx;
    const { get, post, check, report } = harness;

    report(
        "34/35 decide forzado a failover expone servedBy/fallbackUsed en el resultado y en el canvas (issues #838/#875/#876/#889)",
        await check("flow 34", async () => {
            // A saved router with an opt-in fallback chain (#838). The requested
            // router's own chain must be the one walked (#875).
            const saved = await post("routers/save", {
                version: 1,
                name: "e2e-failover",
                switching: "manual",
                routes: [{ name: "execute", models: ["custom/plan"], effort: "low" }],
                fallbackOrder: ["custom/strong"],
            });
            assert.equal(saved.res.status, 200, `routers/save e2e-failover: ${saved.text}`);

            try {
                // Import the real workflow in-process with the SDK stubbed
                // (same resolve hook the unit tests use — no external deps).
                if (typeof module.registerHooks === "function") {
                    module.registerHooks({ resolve: stubExtensionSdk });
                } else {
                    module.register(new URL("../../model-router/test/workflow-hooks.mjs", import.meta.url));
                }
                const { routerDecide } = await import("../../model-router/workflow.mjs");

                const calls = [];
                const result = await routerDecide.run({
                    args: { task: "T", router: "e2e-failover", model: "custom/plan" },
                    runId: "e2e-round34",
                    phase: () => {},
                    log: () => {},
                    agent: async (prompt, options) => {
                        calls.push(options);
                        if (options.model === "custom/plan") {
                            throw Object.assign(new Error("provider answered 503"), { status: 503 });
                        }
                        return '{"route": "execute", "reason": "cheap task"}';
                    },
                });

                assert.equal(result.ok, true, "the alternate answered a valid decision");
                assert.equal(result.router, "e2e-failover");
                assert.equal(result.route, "execute");
                assert.equal(result.servedBy, "custom/strong", "the fallback model served the decide call");
                assert.equal(result.fallbackUsed, true, "the result flags the failover");
                assert.deepEqual(
                    calls.map((c) => c.model),
                    ["custom/plan", "custom/strong"],
                    "primary first, then the router's own first alternate"
                );

                // Issue #889: the trail of THIS decision is what GET / embeds
                // for the canvas «Failover trail» section — servedBy and
                // fallbackUsed must surface there, and the page stays no-store.
                const home = await get("");
                assert.equal(home.res.status, 200, `GET /: ${home.res.status}`);
                assert.equal(home.res.headers.get("cache-control"), "no-store", "the canvas is no-store");
                assert.match(home.text, /"failoverTrail":\{[^}]*"servedBy":"custom\/strong"/, "the canvas trail carries servedBy");
                assert.match(home.text, /"failoverTrail":\{[^}]*"fallbackUsed":true/, "the canvas trail carries fallbackUsed");
            } finally {
                const removed = await post("routers/delete", { name: "e2e-failover" });
                assert.equal(removed.res.status, 200, `cleanup delete: ${removed.text}`);
            }
        })
    );
}

// ---- flow 35: round-34 journey save -> apply -> pins -> 412 -> catalog -> undo
async function runJourney(ctx) {
    const { harness } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    report(
        "35/35 journey round 34: guardar router, aplicar (pins), 412 con revisión obsoleta, catálogo particionado y undo (issue #900)",
        await check("flow 35", async () => {
            const before = await get("routing");
            assert.equal(before.res.status, 200);
            assert.equal(before.res.headers.get("cache-control"), "no-store");
            const planModelBefore = before.json.routing.roles.plan.model;
            let applied = false;

            try {
                // Save the router (token-guarded write).
                const saved = await post("routers/save", {
                    version: 1,
                    name: "e2e-round34",
                    switching: "manual",
                    routes: [
                        { name: "deep-design", models: ["custom/plan"], effort: "high" },
                        { name: "quick-edit", models: ["custom/flash"] },
                    ],
                });
                assert.equal(saved.res.status, 200, `routers/save: ${saved.text}`);
                assert.ok(!saved.text.includes(token), "no token leak in the save body");
                assertNoPathLeak(saved.text, "the routers/save body");

                // Stale-revision save -> 412 conflict (optimistic concurrency),
                // never a 500 and never a write.
                const stale = await post("routers/save", {
                    version: 1,
                    name: "e2e-round34",
                    switching: "manual",
                    routes: [{ name: "deep-design", models: ["custom/flash"] }],
                    baseRevision: "stale00000000000",
                });
                assert.equal(stale.res.status, 412, `stale save: ${stale.res.status}: ${stale.text}`);
                assert.equal(stale.json.conflict, true, "the 412 is flagged as a conflict");
                assert.ok(Array.isArray(stale.json.routers), "the routers 412 returns the current list");
                assert.equal(stale.res.headers.get("cache-control"), "no-store", "the conflict answer is no-store");
                assertNoPathLeak(stale.text, "the routers 412 body");

                // Apply: the routes become role pins and the router goes active.
                const apply = await post("routers/apply", { name: "e2e-round34" });
                assert.equal(apply.res.status, 200, `apply: ${apply.text}`);
                assert.ok(Object.keys(apply.json.matched ?? {}).length, "apply matched at least one route");
                applied = true;
                const afterApply = await get("routing");
                assert.equal(afterApply.json.routing.activeRouter?.name, "e2e-round34", "the applied router is active");
                assert.equal(afterApply.json.routing.roles.plan.model, "custom/plan", "the deep-design pin landed on plan");

                // Catalog partition over HTTP: filtering to the custom provider
                // yields exactly its models and never leaks another's.
                const catalog = await get("catalog");
                assert.equal(catalog.res.status, 200, `GET /catalog: ${catalog.res.status}`);
                const providers = catalog.json.catalog.providers;
                assert.ok(providers.length >= 2, `expected 2+ providers to partition, got ${providers?.length}`);
                for (const provider of providers) {
                    // The renderer's filter: a model belongs to the provider
                    // equal to the "<provider>/" prefix of its id.
                    assert.ok(
                        provider.models.every((m) => m.id.startsWith(`${provider.id}/`)),
                        `provider «${provider.id}» ships only its own models`
                    );
                }
                const custom = providers.find((p) => p.id === "custom");
                assert.ok(custom, "the custom provider is present");
                assert.ok(custom.models.some((m) => m.id === "custom/plan"), "custom models survive the partition");
                assert.ok(!custom.models.some((m) => m.id === "other/big"), "the other provider's model never leaks in");
                assert.ok(!catalog.text.includes(token), "no token in the catalog payload");

                // Undo: the pre-apply routing state comes back.
                const undo = await post("undo", {});
                assert.equal(undo.res.status, 200, `undo: ${undo.text}`);
                assert.equal(undo.json.routing.roles.plan.model, planModelBefore, "the pre-apply plan pin is back");
                assert.notEqual(undo.json.routing.activeRouter?.name, "e2e-round34", "undo rewrote the applied-router snapshot");
                applied = false;
            } finally {
                // Restore: undo the apply if a failed assertion left it active,
                // and make sure the routers store is as it was found.
                if (applied) await post("undo", {});
                const list = await get("routers");
                if ((list.json?.routers ?? []).some((r) => r.name === "e2e-round34")) {
                    await post("routers/delete", { name: "e2e-round34" });
                }
            }
        })
    );
}

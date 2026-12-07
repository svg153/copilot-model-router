// SSE + auth domain: flow 6 — unauthenticated POST/SSE -> 403 (anonymous
// requests never consume an SSE slot, #197) and the sanitized GET /catalog.
// Issue #430 split.

import assert from "node:assert/strict";
import { STUB_CATALOG } from "./helpers.mjs";

export async function run(ctx) {
    const { harness } = ctx;
    const { get, check, report, assertNoPathLeak } = harness;
    const { base, token } = ctx;

    // ---- flow 6: unauthenticated POST/SSE -> 403; GET /catalog is sanitized ------
    report(
        "6/15 POST y GET /events sin token -> 403 (sin plazas SSE, #197); GET /catalog responde catálogo + diagnósticos",
        await check("flow 6", async () => {
            const unauth = await fetch(`${base}routing`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ roles: {} }),
            });
            assert.equal(unauth.status, 403, `expected 403, got ${unauth.status}`);
            const unauthBody = await unauth.json();
            assert.match(unauthBody.error, /X-Router-Token/, "403 explains the missing token");
            assert.ok(!JSON.stringify(unauthBody).includes(token), "the 403 body never echoes the token");
            assertNoPathLeak(JSON.stringify(unauthBody), "the 403 body");

            const wrong = await fetch(`${base}reset`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Router-Token": "deadbeefdeadbeef" },
                body: "{}",
            });
            assert.equal(wrong.status, 403, "a wrong token is rejected too");

            // Issue #197/#467: the SSE endpoint is token-gated as well, and an
            // anonymous stream request must never occupy one of the 4 slots.
            // Since #467 the token rides in the Authorization header, never in
            // the URL, so a legacy ?token= probe is refused like an anonymous one.
            const sseNoToken = await fetch(`${base}events`);
            assert.equal(sseNoToken.status, 403, `GET /events without the token: ${sseNoToken.status}`);
            assert.equal(sseNoToken.headers.get("cache-control"), "no-store", "the SSE refusal is no-store");
            const sseBody = await sseNoToken.text();
            assert.ok(!sseBody.includes(token), "the SSE 403 body never echoes the token");

            for (let i = 0; i < 6; i++) {
                const refused = await fetch(`${base}events?token=${token}`);
                assert.equal(refused.status, 403, `legacy ?token= attempt ${i + 1} refused (#467)`);
                await refused.body?.cancel?.();
            }
            const sseAuth = await fetch(`${base}events`, { headers: { Authorization: `Bearer ${token}` } });
            assert.equal(sseAuth.status, 200, "anonymous attempts consumed no slots: the real client still opens");
            assert.match(sseAuth.headers.get("content-type") || "", /text\/event-stream/, "authenticated stream opens");
            await sseAuth.body?.cancel?.();

            const out = await get("catalog");
            assert.equal(out.res.status, 200);
            assert.equal(out.res.headers.get("cache-control"), "no-store", "catalog is no-store too");
            assert.equal(out.json.catalog.source, STUB_CATALOG.source);
            assert.ok(Array.isArray(out.json.catalog.providers) && out.json.catalog.providers.length, "providers listed");
            const diag = out.json.diagnostics;
            assert.ok(diag, "diagnostics present");
            assert.equal(typeof diag.modelCount, "number");
            assert.ok(diag.roles, "per-role availability table");
            assert.ok(Array.isArray(diag.degraded), "degraded event list (issue #120)");
            assert.equal(diag.degraded.length, 0, "no degraded steps were recorded during this run");
            assert.ok(!out.text.includes(token), "no token in the catalog payload");
        })
    );
}

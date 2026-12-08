// Real rate-limit domain (issue #766): the 429 + Retry-After contract over
// real loopback HTTP. The unit suite (model-router/test/rate-limit.test.mjs)
// drives createRequestHandler with an injected clock; this flow boots actual
// throwaway servers on ephemeral 127.0.0.1 ports and hammers them over fetch:
//
//   Part A (issue spec): a server booted with ROUTER_RATE_LIMIT_PER_MIN=1
//   answers the second POST with 429, a positive Retry-After (seconds), a
//   no-store Cache-Control, and the sanitized ClientError-style body — and GETs
//   interleaved between the hammering POSTs are never counted nor throttled.
//
//   Part B (deterministic window reset): a server booted with a prebuilt
//   limiter on a SHORT window (createRateLimiter, same factory as production)
//   exhausts its budget, gets 429, then — once the short window elapses —
//   serves POSTs again. The short window keeps the reset deterministic in CI
//   without any long sleep; a bounded poll absorbs timer jitter.
//
//   Part C (issue #801): the per-route gate over real HTTP. A server booted
//   with a prebuilt createRouteRateLimiter (small per-path budgets, short
//   window) answers the third GET /routing with 429 + Retry-After +
//   RateLimit-Limit/Remaining + no-store, while GET /defaults — a different
//   route with its own budget — keeps serving 200 (route isolation).
//
// Like flow 15 (gaps.mjs), these are throwaway second servers over the same
// COPILOT_HOME; the env override is restored in a finally so no other domain
// sees it.

import assert from "node:assert/strict";
import { createRateLimiter, createRouteRateLimiter } from "../../model-router/server/http.mjs";
import { STUB_CATALOG, closeServer } from "./helpers.mjs";

// Window used by the Part B injected limiter. Short enough that the reset is
// testable in milliseconds-scale, long enough that the hammering POSTs above
// cannot race the expiry between requests.
const SHORT_WINDOW_MS = 1_200;

export async function run(ctx) {
    const { harness, startServer } = ctx;
    const { check, report, assertNoPathLeak } = harness;

    const bootThrowaway = (extraDeps = {}) =>
        startServer({
            fetchCatalog: async () => STUB_CATALOG,
            fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
            applySubagentSettings: async () => true,
            // Rate-limit replies are handled responses, never unexpected
            // errors; anything logged here would mean a regression.
            logError: () => {
                throw new Error("unexpected server error logged during the rate-limit flow");
            },
            ...extraDeps,
        });

    // One POST /undo against a throwaway server: the limiter runs before route
    // dispatch, so any non-429 status (200, or a curated 400 when the undo
    // stack is empty) proves the request passed the gate.
    const hammer = async (entry) => {
        const res = await fetch(`${entry.url}undo`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: "{}",
        });
        const text = await res.text();
        return { res, text, json: text ? JSON.parse(text) : null };
    };

    // ---- Single flow: the real 429 contracts + the deterministic reset -----
    report(
        "24/24 429 + Retry-After reales: env de rate limit minimo -> 429 con cabecera y body curado; GETs nunca cuentan; ventana corta restablece; gate por ruta (issue #801) aísla rutas",
        await check("flow 24", async () => {
            // ---- Part A: ROUTER_RATE_LIMIT_PER_MIN over real HTTP ----------
            const savedEnv = process.env.ROUTER_RATE_LIMIT_PER_MIN;
            process.env.ROUTER_RATE_LIMIT_PER_MIN = "1";
            const envEntry = await bootThrowaway();
            try {
                // First POST consumes the whole budget of 1 -> passes the gate.
                const first = await hammer(envEntry);
                assert.ok(first.res.status < 500, `first POST passed the gate, got ${first.res.status}: ${first.text}`);
                assert.notEqual(first.res.status, 429, "the first POST inside the window is allowed");

                // GETs are never counted and never throttled.
                for (let i = 0; i < 3; i += 1) {
                    const read = await fetch(`${envEntry.url}routing`);
                    assert.equal(read.status, 200, `GET /routing while the bucket is exhausted: ${read.status}`);
                    await read.text();
                }

                // Second POST: the budget is spent -> sanitized 429.
                const denied = await hammer(envEntry);
                assert.equal(denied.res.status, 429, `second POST must be refused, got ${denied.res.status}: ${denied.text}`);

                const retryAfter = Number(denied.res.headers.get("retry-after"));
                assert.ok(
                    Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60,
                    `Retry-After is a positive seconds value within the window, got ${denied.res.headers.get("retry-after")}`
                );
                assert.equal(denied.res.headers.get("cache-control"), "no-store", "the 429 keeps no-store");

                // Body: the sanitized wire text, ClientError-style JSON, nothing else.
                assert.equal(denied.json.error, "Too many requests; slow down and retry.", "curated 429 message");
                assert.ok(!denied.text.includes(envEntry.token), "the 429 body never leaks the token");
                assertNoPathLeak(denied.text, "the 429 body");
            } finally {
                if (savedEnv === undefined) delete process.env.ROUTER_RATE_LIMIT_PER_MIN;
                else process.env.ROUTER_RATE_LIMIT_PER_MIN = savedEnv;
                await closeServer(envEntry);
            }

            // ---- Part B: window reset with a short injected window ---------
            const limiter = createRateLimiter({ limitPerMinute: 2, windowMs: SHORT_WINDOW_MS });
            const shortEntry = await bootThrowaway({ rateLimiter: limiter });
            try {
                // Two hits fit the budget; the third is refused.
                for (let i = 0; i < 2; i += 1) {
                    const allowed = await hammer(shortEntry);
                    assert.ok(allowed.res.status < 500, `allowed POST ${i + 1}: got ${allowed.res.status}: ${allowed.text}`);
                    assert.notEqual(allowed.res.status, 429, `allowed POST ${i + 1} must pass the gate`);
                }
                const denied = await hammer(shortEntry);
                assert.equal(denied.res.status, 429, `third POST inside the short window: ${denied.res.status}: ${denied.text}`);
                const retryAfter = Number(denied.res.headers.get("retry-after"));
                assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `positive Retry-After, got ${retryAfter}`);

                // Deterministic reset: poll past the short window (bounded, so a
                // hung server fails fast instead of stalling the suite). The
                // sliding window expires shortly after the first allowed hit.
                const deadline = Date.now() + 5 * SHORT_WINDOW_MS;
                let after = denied;
                while (after.res.status === 429 && Date.now() < deadline) {
                    await new Promise((resolve) => {
                        setTimeout(resolve, 100);
                    });
                    after = await hammer(shortEntry);
                }
                assert.notEqual(after.res.status, 429, "the limit resets once the window elapses");
                assert.ok(after.res.status < 500, `post-reset POST is healthy, got ${after.res.status}: ${after.text}`);
            } finally {
                await closeServer(shortEntry);
            }

            // ---- Part C (issue #801): per-route gate over real HTTP --------
            const routeLimiter = createRouteRateLimiter({
                limits: { "/routing": 2, "/defaults": 60 },
                windowMs: SHORT_WINDOW_MS,
            });
            const routeEntry = await bootThrowaway({ routeRateLimiter: routeLimiter });
            try {
                // Two GETs fit /routing's budget; the third is refused.
                for (let i = 0; i < 2; i += 1) {
                    const allowed = await fetch(`${routeEntry.url}routing`);
                    const allowedText = await allowed.text();
                    assert.notEqual(allowed.status, 429, `allowed GET /routing ${i + 1}: ${allowed.status}: ${allowedText}`);
                    assert.ok(allowed.status < 500, `allowed GET /routing ${i + 1} is healthy, got ${allowed.status}`);
                }
                const denied = await fetch(`${routeEntry.url}routing`);
                const deniedText = await denied.text();
                assert.equal(denied.status, 429, `third GET /routing inside the short window: ${denied.status}: ${deniedText}`);

                const retryAfter = Number(denied.headers.get("retry-after"));
                assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `positive Retry-After, got ${retryAfter}`);
                assert.equal(denied.headers.get("ratelimit-limit"), "2", "RateLimit-Limit echoes the route budget");
                assert.equal(denied.headers.get("ratelimit-remaining"), "0", "a denied hit reports zero remaining");
                assert.equal(denied.headers.get("cache-control"), "no-store", "the 429 keeps no-store");
                const deniedJson = JSON.parse(deniedText);
                assert.equal(deniedJson.error, "Too many requests; slow down and retry.", "curated 429 message");
                assertNoPathLeak(deniedText, "the per-route 429 body");

                // Route isolation: /defaults carries its own budget and keeps
                // serving while /routing is throttled.
                const other = await fetch(`${routeEntry.url}defaults`);
                const otherText = await other.text();
                assert.notEqual(other.status, 429, `GET /defaults while /routing is throttled: ${other.status}: ${otherText}`);
                assert.ok(other.status < 500, `GET /defaults is healthy, got ${other.status}`);
            } finally {
                await closeServer(routeEntry);
            }
        })
    );
}

// Issue #751: in-memory sliding-window rate limit for token-guarded POSTs.
// Covers the limiter factory (limit enforcement, window reset, Retry-After,
// kill-switch) with an INJECTED clock — no real timers — plus the routes.mjs
// integration (429 + Retry-After header, GETs never counted) and the
// ROUTER_RATE_LIMIT_PER_MIN env resolution. Same COPILOT_HOME isolation as
// http-timeout.test.mjs: a throwaway directory, import after fixing the env.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-751-"));
process.env.COPILOT_HOME = home;

const {
    DEFAULT_MAX_RATE_LIMIT_KEYS,
    DEFAULT_RATE_LIMIT_PER_MIN,
    RATE_LIMIT_WINDOW_MS,
    createRateLimiter,
    rateLimitKey,
    resolveRateLimitPerMin,
} = await import("../server/http.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");
const { readEnv } = await import("../routing/env.mjs");

after(async () => {
    await removeTempDir(home);
});

/** Clock double: returns a `now()` that advances only when told. */
function makeClock(start = 1_000_000) {
    let t = start;
    return {
        now: () => t,
        advance: (ms) => { t += ms; },
    };
}

// --------------------------------------------------------------------------
// 1) Limiter factory: enforcement, Retry-After, window reset, kill-switch.
// --------------------------------------------------------------------------

test("allows up to the limit and denies the request beyond it", () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ limitPerMinute: 3, now: clock.now });
    for (let i = 0; i < 3; i++) {
        assert.equal(limiter.check("a").allowed, true, `hit ${i + 1} is inside the budget`);
    }
    const denied = limiter.check("a");
    assert.equal(denied.allowed, false, "the 4th hit within the window is refused");
    assert.ok(denied.retryAfterSeconds >= 1, "a denied hit always carries a positive Retry-After");
});

test("buckets are independent per key", () => {
    const limiter = createRateLimiter({ limitPerMinute: 1, now: makeClock().now });
    assert.equal(limiter.check("a").allowed, true);
    assert.equal(limiter.check("a").allowed, false);
    assert.equal(limiter.check("b").allowed, true, "a second key has its own budget");
});

test("the window slides: old hits expire and free budget again", () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ limitPerMinute: 2, now: clock.now });
    assert.equal(limiter.check("a").allowed, true); // t0
    clock.advance(30_000);
    assert.equal(limiter.check("a").allowed, true); // t0+30s
    clock.advance(29_000); // t0+59s: both hits still inside the 60s window
    assert.equal(limiter.check("a").allowed, false);
    clock.advance(2_000); // t0+61s: the first hit has expired
    assert.equal(limiter.check("a").allowed, true, "the window reset frees the oldest slot");
});

test("Retry-After counts down to the oldest hit's expiry", () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ limitPerMinute: 1, now: clock.now });
    assert.equal(limiter.check("a").allowed, true); // hit at t0
    const denied = limiter.check("a"); // same ms: full window left
    assert.equal(denied.retryAfterSeconds, Math.ceil(RATE_LIMIT_WINDOW_MS / 1000));
    clock.advance(30_000);
    assert.equal(limiter.check("a").retryAfterSeconds, 30, "30s remain of the 60s window");
    clock.advance(29_500); // t0+59.5s: hit still inside, sub-second left
    assert.equal(limiter.check("a").retryAfterSeconds, 1, "never below 1 second");
});

test("a non-positive limit disables the gate entirely", () => {
    for (const limit of [0, -5]) {
        const limiter = createRateLimiter({ limitPerMinute: limit, now: makeClock().now });
        for (let i = 0; i < 50; i++) {
            assert.equal(limiter.check("a").allowed, true, `limit ${limit} never denies`);
        }
    }
});

test("the default budget is at least 300 requests per minute", () => {
    assert.ok(DEFAULT_RATE_LIMIT_PER_MIN >= 300, `default is ${DEFAULT_RATE_LIMIT_PER_MIN}`);
    const limiter = createRateLimiter({ now: makeClock().now }); // factory default
    for (let i = 0; i < DEFAULT_RATE_LIMIT_PER_MIN; i++) {
        assert.equal(limiter.check("a").allowed, true);
    }
    assert.equal(limiter.check("a").allowed, false);
});

// --------------------------------------------------------------------------
// 1b) Issue #761: bounded memory — expired purge + LRU cap, no behaviour change.
// --------------------------------------------------------------------------

test("Issue #761: expired keys are purged when the key cap is exceeded", () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ limitPerMinute: 10, maxKeys: 5, now: clock.now });
    for (let i = 0; i < 5; i++) {
        assert.equal(limiter.check(`stale-${i}`).allowed, true);
    }
    assert.equal(limiter.size, 5, "the map holds the five fresh buckets");
    clock.advance(RATE_LIMIT_WINDOW_MS + 1); // every stale bucket is now dead
    assert.equal(limiter.check("fresh").allowed, true);
    // The insert overshoots the cap (6 > 5): the purge drops the expired ones.
    assert.equal(limiter.size, 1, "fully-expired buckets never survive the purge");
});

test("Issue #761: the LRU cap never evicts keys that keep being hit", () => {
    const clock = makeClock();
    const cap = 3;
    const limiter = createRateLimiter({ limitPerMinute: 10, maxKeys: cap, now: clock.now });
    // "hot" is re-touched between every other-key insert, so it is always the
    // most recently used and survives the cap pressure untouched.
    let allowed = 0;
    for (let i = 0; i < 6; i++) {
        if (limiter.check("hot").allowed) allowed++;
        if (i < 4) limiter.check(`other-${i}`);
        assert.ok(limiter.size <= cap, `the map stays capped at ${cap}`);
    }
    assert.equal(allowed, 6, "the hot key was never evicted mid-run");
    while (limiter.check("hot").allowed) { /* drain the rest of the budget */ }
    assert.equal(limiter.check("hot").allowed, false, "the hot key still hits its limit");
});

test("Issue #761: over-cap purge drops the least-recently-hit active bucket", () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ limitPerMinute: 10, maxKeys: 3, now: clock.now });
    limiter.check("a");
    limiter.check("b");
    limiter.check("c");
    limiter.check("a"); // refreshes "a"; "b" becomes the least-recently-used
    assert.equal(limiter.check("d").allowed, true); // 4 keys > cap of 3 -> purge
    assert.equal(limiter.size, 3, "the purge trims back to the cap");
    // "b" was the LRU victim: its bucket is gone, so it gets a fresh budget.
    assert.equal(limiter.check("b").allowed, true, "the evicted LRU bucket starts over");
    // "a" and "c" were kept: their existing hits still count against them.
    for (let i = 0; i < 8; i++) {
        assert.equal(limiter.check("a").allowed, true, `a keeps its original budget (${i + 1})`);
    }
    assert.equal(limiter.check("a").allowed, false, "a's surviving hits are still enforced");
});

test("Issue #761: a non-positive maxKeys means no cap and no purge", () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ limitPerMinute: 10, maxKeys: 0, now: clock.now });
    for (let i = 0; i < 50; i++) {
        limiter.check(`k${i}`);
    }
    assert.equal(limiter.size, 50, "maxKeys <= 0 disables the cap (kill-switch convention)");
});

test("Issue #761: the factory default bounds the map at DEFAULT_MAX_RATE_LIMIT_KEYS", () => {
    assert.ok(DEFAULT_MAX_RATE_LIMIT_KEYS >= 1000, `default cap is ${DEFAULT_MAX_RATE_LIMIT_KEYS}`);
    const limiter = createRateLimiter({ limitPerMinute: 10, now: makeClock().now });
    for (let i = 0; i < DEFAULT_MAX_RATE_LIMIT_KEYS + 250; i++) {
        limiter.check(`k${i}`);
    }
    assert.ok(limiter.size <= DEFAULT_MAX_RATE_LIMIT_KEYS, `size ${limiter.size} stays within the cap`);
});

// --------------------------------------------------------------------------
// 2) Bucket keys: token hashes, client address fallback, no secret leakage.
// --------------------------------------------------------------------------

test("rateLimitKey hashes the token and falls back to the client address", () => {
    const key = rateLimitKey({ "x-router-token": "secret-token" }, "127.0.0.1");
    assert.ok(key.startsWith("token:"), "a supplied token buckets as token:*");
    assert.ok(!key.includes("secret-token"), "the raw secret never becomes the key");
    assert.equal(
        rateLimitKey({ "x-router-token": "secret-token" }, "10.0.0.1"),
        key,
        "the key is stable for the same token"
    );
    assert.equal(rateLimitKey({}, "127.0.0.1"), "ip:127.0.0.1", "no token -> client-address bucket");
    assert.equal(rateLimitKey({}, undefined), "ip:unknown", "no address -> unknown bucket");
});

// --------------------------------------------------------------------------
// 3) Routes integration: POSTs are gated, GETs are not, 429 + Retry-After.
// --------------------------------------------------------------------------

const TOKEN = "test-token-751";

function makeCtx(rateLimiter) {
    return {
        entry: { token: TOKEN, clients: new Set(), boundPort: undefined },
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "2026-12-07T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        reportUnexpected: () => {},
        notifyAfterPersist: async () => {},
        withDegraded: async (fn) => fn(),
        broadcastRoutersDepth: () => {},
        requestTimeoutMs: 0,
        scheduleTimeout: () => {},
        sseMaxConnections: 4,
        sseHeartbeatMs: 1_000,
        sseRetryMs: 1_000,
        vendorDir: join(home, "vendor"),
        rateLimiter,
    };
}

function makeReqRes({ method = "POST", url = "/routing", headers = {} } = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { host: "127.0.0.1:9", ...headers };
    req.destroy = () => {};
    req.setTimeout = () => {};

    const res = new EventEmitter();
    res.headersSent = false;
    res.statusCode = undefined;
    res.responseHeaders = undefined;
    res.bodyChunks = [];
    // Issue #815: fake setHeader; writeHead merges it like Node does (explicit
    // writeHead headers win over setHeader ones).
    res.setHeaders = {};
    res.setHeader = (name, value) => { res.setHeaders[name] = String(value); };
    res.writeHead = (status, headers) => {
        res.headersSent = true;
        res.statusCode = status;
        res.responseHeaders = { ...res.setHeaders, ...headers };
    };
    res.end = (body) => {
        if (body !== undefined) res.bodyChunks.push(String(body));
        res.emit("finish");
    };
    return { req, res };
}

test("POSTs past the limit get a 429 with Retry-After; GETs are never counted", async () => {
    const clock = makeClock();
    const limiter = createRateLimiter({ limitPerMinute: 2, now: clock.now });
    const handle = createRequestHandler(makeCtx(limiter));

    // Two allowed POSTs: the handler parks in readBody (stalled fake client);
    // swallow the pending promises so nothing surfaces as unhandled.
    for (let i = 0; i < 2; i++) {
        const { req, res } = makeReqRes({ headers: { "x-router-token": TOKEN } });
        handle(req, res).catch(() => {});
        // Issue #815: an allowed POST carries the unified RateLimit-* pair.
        assert.equal(res.setHeaders["RateLimit-Limit"], "2", `POST ${i + 1} echoes the POST budget`);
        assert.equal(res.setHeaders["RateLimit-Remaining"], String(1 - i), `POST ${i + 1} reports the budget left`);
    }
    const deniedReq = makeReqRes({ headers: { "x-router-token": TOKEN } });
    await handle(deniedReq.req, deniedReq.res);
    assert.equal(deniedReq.res.statusCode, 429, "the third POST inside the window is refused");
    assert.equal(deniedReq.res.responseHeaders["Retry-After"], "60", "Retry-After carries the seconds left");
    assert.equal(deniedReq.res.responseHeaders["Cache-Control"], "no-store", "the 429 keeps no-store");
    // Issue #815: the POST 429 now ships the same RateLimit-* pair as the
    // per-route gate, next to Retry-After.
    assert.equal(deniedReq.res.responseHeaders["RateLimit-Limit"], "2", "the POST 429 echoes the budget");
    assert.equal(deniedReq.res.responseHeaders["RateLimit-Remaining"], "0", "a denied POST reports zero remaining");
    const payload = JSON.parse(deniedReq.res.bodyChunks.join(""));
    assert.equal(typeof payload.error, "string");
    assert.ok(payload.error.length > 0, "the 429 carries sanitized text");

    // GETs do not touch the limiter: with the POST bucket already exhausted,
    // an unknown GET still gets its ordinary 404, not a 429.
    for (let i = 0; i < 3; i++) {
        const { req, res } = makeReqRes({ method: "GET", url: "/nope", headers: {} });
        await handle(req, res);
        assert.equal(res.statusCode, 404, "GETs are exempt from the POST limiter");
    }

    // Window reset: after 60s the POST bucket is empty again.
    clock.advance(RATE_LIMIT_WINDOW_MS + 1);
    const afterReset = makeReqRes({ headers: { "x-router-token": TOKEN } });
    handle(afterReset.req, afterReset.res).catch(() => {});
    assert.notEqual(afterReset.res.statusCode, 429, "the window reset lets POSTs through again");
});

test("requests without a token bucket by client address", async () => {
    const limiter = createRateLimiter({ limitPerMinute: 1, now: makeClock().now });
    const handle = createRequestHandler(makeCtx(limiter));
    const req = makeReqRes({ headers: {} }); // no token -> ip:unknown bucket
    req.req.socket = { remoteAddress: "127.0.0.1" };
    handle(req.req, req.res).catch(() => {}); // allowed, parks in the token 403 path
    const second = makeReqRes({ headers: {} });
    second.req.socket = { remoteAddress: "127.0.0.1" };
    await handle(second.req, second.res);
    assert.equal(second.res.statusCode, 429, "the second unauthenticated POST is refused");
});

// --------------------------------------------------------------------------
// 4) Env override: ROUTER_RATE_LIMIT_PER_MIN resolution.
// --------------------------------------------------------------------------

test("ROUTER_RATE_LIMIT_PER_MIN defaults to 300 and overrides the budget", () => {
    const saved = process.env.ROUTER_RATE_LIMIT_PER_MIN;
    try {
        delete process.env.ROUTER_RATE_LIMIT_PER_MIN;
        assert.equal(readEnv("ROUTER_RATE_LIMIT_PER_MIN"), "300", "schema default is 300");
        assert.equal(resolveRateLimitPerMin(), DEFAULT_RATE_LIMIT_PER_MIN);

        process.env.ROUTER_RATE_LIMIT_PER_MIN = "42";
        assert.equal(resolveRateLimitPerMin(), 42, "the env var overrides the budget");

        process.env.ROUTER_RATE_LIMIT_PER_MIN = "not-a-number";
        assert.equal(
            resolveRateLimitPerMin(),
            DEFAULT_RATE_LIMIT_PER_MIN,
            "an invalid value falls back to the default"
        );

        process.env.ROUTER_RATE_LIMIT_PER_MIN = "0";
        assert.equal(resolveRateLimitPerMin(), DEFAULT_RATE_LIMIT_PER_MIN, "zero is not a valid budget");
    } finally {
        if (saved === undefined) delete process.env.ROUTER_RATE_LIMIT_PER_MIN;
        else process.env.ROUTER_RATE_LIMIT_PER_MIN = saved;
    }
});

test("a numeric deps override wins over the env var", () => {
    assert.equal(resolveRateLimitPerMin(7), 7);
    assert.equal(resolveRateLimitPerMin(2.9), 2, "fractional budgets floor to whole requests");
});

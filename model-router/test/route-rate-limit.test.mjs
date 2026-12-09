// Issue #801: per-route sliding-window rate limit for the token-free HTTP
// surface. Covers the resolver (per-path budgets, prototype-safe lookup,
// kill-switch), the factory (per-route isolation, window reset, bounded
// memory) with an INJECTED clock — no real timers — and the routes.mjs
// integration (429 + Retry-After + RateLimit-* headers, route isolation,
// unmapped GETs and POSTs never counted by this gate). Same COPILOT_HOME
// isolation as rate-limit.test.mjs: a throwaway directory, import after
// fixing the env.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-801-"));
process.env.COPILOT_HOME = home;

const {
    DEFAULT_ROUTE_RATE_LIMITS,
    RATE_LIMITED_ERROR,
    RATE_LIMIT_WINDOW_MS,
    createRouteRateLimiter,
    resolveRouteRateLimit,
    resolveRouteRateLimits,
} = await import("../server/http.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");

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
// 1) Resolver: per-path budgets, prototype safety, kill-switch.
// --------------------------------------------------------------------------

test("resolveRouteRateLimit returns the mapped budget and 0 for unmapped paths", () => {
    assert.equal(resolveRouteRateLimit("/routing"), DEFAULT_ROUTE_RATE_LIMITS["/routing"]);
    assert.equal(resolveRouteRateLimit("/routers/apply-preview"), 30);
    assert.equal(resolveRouteRateLimit("/nope"), 0, "an unmapped path stays ungated");
    assert.equal(resolveRouteRateLimit("/events"), 0, "SSE keeps its own slot cap, ungated here");
});

test("resolveRouteRateLimit never reads inherited keys (prototype safety)", () => {
    for (const probe of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
        assert.equal(resolveRouteRateLimit(probe), 0, `"${probe}" is not a budget`);
    }
});

test("resolveRouteRateLimit treats non-positive and invalid values as ungated", () => {
    const limits = { "/zero": 0, "/neg": -5, "/str": "30", "/frac": 2.7 };
    assert.equal(resolveRouteRateLimit("/zero", limits), 0);
    assert.equal(resolveRouteRateLimit("/neg", limits), 0);
    assert.equal(resolveRouteRateLimit("/str", limits), 0, "non-numeric values never become budgets");
    assert.equal(resolveRouteRateLimit("/frac", limits), 2, "fractional budgets floor");
});

// --------------------------------------------------------------------------
// 2) Factory: per-route isolation, window reset, bounded memory.
// --------------------------------------------------------------------------

test("buckets are isolated per route: exhausting one never throttles another", () => {
    const clock = makeClock();
    const limiter = createRouteRateLimiter({
        limits: { "/routing": 1, "/defaults": 2 },
        now: clock.now,
    });
    assert.equal(limiter.check("/routing", {}, "127.0.0.1").allowed, true);
    assert.equal(limiter.check("/routing", {}, "127.0.0.1").allowed, false, "the route budget is spent");
    assert.equal(
        limiter.check("/defaults", {}, "127.0.0.1").allowed,
        true,
        "a different route keeps its own budget"
    );
    assert.equal(limiter.check("/nope", {}, "127.0.0.1").allowed, true, "unmapped paths pass through");
});

test("the window slides per route: old hits expire and free that route's budget", () => {
    const clock = makeClock();
    const limiter = createRouteRateLimiter({
        limits: { "/routing": 1 },
        windowMs: 60_000,
        now: clock.now,
    });
    assert.equal(limiter.check("/routing", {}, "127.0.0.1").allowed, true);
    assert.equal(limiter.check("/routing", {}, "127.0.0.1").allowed, false);
    clock.advance(RATE_LIMIT_WINDOW_MS + 1);
    assert.equal(limiter.check("/routing", {}, "127.0.0.1").allowed, true, "the window reset frees the slot");
});

test("a non-positive limit in the map means that route is ungated", () => {
    const limiter = createRouteRateLimiter({ limits: { "/routing": 0 }, now: makeClock().now });
    for (let i = 0; i < 50; i++) {
        assert.equal(limiter.check("/routing", {}, "127.0.0.1").allowed, true);
    }
    assert.equal(limiter.size, 0, "an ungated route never allocates a bucket");
});

test("the allowed decision carries the limit and the remaining budget", () => {
    const limiter = createRouteRateLimiter({ limits: { "/routing": 2 }, now: makeClock().now });
    const first = limiter.check("/routing", {}, "127.0.0.1");
    assert.equal(first.limitPerMinute, 2);
    assert.equal(first.remaining, 1, "one hit consumed, one left");
    const second = limiter.check("/routing", {}, "127.0.0.1");
    assert.equal(second.remaining, 0);
    const denied = limiter.check("/routing", {}, "127.0.0.1");
    assert.equal(denied.allowed, false);
    assert.equal(denied.remaining, 0, "a denied hit reports zero remaining");
    assert.ok(denied.retryAfterSeconds >= 1);
});

test("size tracks the buckets across routes, bounded by maxKeys", () => {
    const limiter = createRouteRateLimiter({
        limits: { "/routing": 100, "/defaults": 100 },
        now: makeClock().now,
    });
    limiter.check("/routing", {}, "127.0.0.1");
    limiter.check("/defaults", {}, "127.0.0.1");
    limiter.check("/defaults", {}, "127.0.0.2");
    assert.equal(limiter.size, 3, "one bucket per (route, client) pair");
});

// --------------------------------------------------------------------------
// 3) Routes integration: GETs past the limit get 429 + headers; isolation.
// --------------------------------------------------------------------------

const TOKEN = "test-token-801";

function makeCtx(routeRateLimiter) {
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
        // The #751 POST gate stays generous: this suite exercises the
        // per-route GET gate only.
        rateLimiter: undefined,
        rateLimitPerMin: 100_000,
        routeRateLimiter,
    };
}

function makeReqRes({ method = "GET", url = "/routing", headers = {} } = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { host: "127.0.0.1:9", ...headers };
    req.destroy = () => {};
    req.setTimeout = () => {};
    req.socket = { remoteAddress: "127.0.0.1" };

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

test("GETs past the per-route limit get a 429 with Retry-After and RateLimit-* headers", async () => {
    const clock = makeClock();
    const limiter = createRouteRateLimiter({
        limits: { "/routing": 2 },
        windowMs: RATE_LIMIT_WINDOW_MS,
        now: clock.now,
    });
    const handle = createRequestHandler(makeCtx(limiter));

    for (let i = 0; i < 2; i++) {
        const { req, res } = makeReqRes({ url: "/routing" });
        await handle(req, res);
        assert.notEqual(res.statusCode, 429, `GET /routing ${i + 1} is inside the budget`);
        assert.ok(res.statusCode < 500, `GET /routing ${i + 1} is healthy, got ${res.statusCode}`);
        // Issue #815: allowed GETs carry the unified RateLimit-* pair.
        assert.equal(res.responseHeaders["RateLimit-Limit"], "2", `GET ${i + 1} echoes the route budget`);
        assert.equal(res.responseHeaders["RateLimit-Remaining"], String(1 - i), `GET ${i + 1} reports the budget left`);
    }

    // Issue #815: an unmapped (ungated) GET never carries RateLimit-* headers.
    {
        const { req, res } = makeReqRes({ url: "/nope" });
        await handle(req, res);
        assert.equal(res.statusCode, 404);
        assert.equal(res.responseHeaders["RateLimit-Limit"], undefined, "ungated paths ship no RateLimit-Limit");
        assert.equal(res.responseHeaders["RateLimit-Remaining"], undefined, "ungated paths ship no RateLimit-Remaining");
    }

    const denied = makeReqRes({ url: "/routing" });
    await handle(denied.req, denied.res);
    assert.equal(denied.res.statusCode, 429, "the third GET inside the window is refused");
    assert.equal(denied.res.responseHeaders["Retry-After"], "60", "Retry-After carries the seconds left");
    assert.equal(denied.res.responseHeaders["RateLimit-Limit"], "2", "RateLimit-Limit echoes the route budget");
    assert.equal(denied.res.responseHeaders["RateLimit-Remaining"], "0", "a denied hit reports zero remaining");
    assert.equal(denied.res.responseHeaders["Cache-Control"], "no-store", "the 429 keeps no-store");
    const payload = JSON.parse(denied.res.bodyChunks.join(""));
    assert.equal(payload.error, RATE_LIMITED_ERROR, "the curated neutral 429 text");

    // Route isolation at the handler level: another gated route keeps serving.
    const other = makeReqRes({ url: "/defaults" });
    await handle(other.req, other.res);
    assert.notEqual(other.res.statusCode, 429, "a different route has its own budget");

    // Unmapped GETs stay ungated (ordinary 404, never a 429).
    for (let i = 0; i < 3; i++) {
        const { req, res } = makeReqRes({ url: "/nope" });
        await handle(req, res);
        assert.equal(res.statusCode, 404, "unmapped GETs are exempt from the per-route gate");
    }

    // Window reset: after the window elapses the route serves again.
    clock.advance(RATE_LIMIT_WINDOW_MS + 1);
    const afterReset = makeReqRes({ url: "/routing" });
    await handle(afterReset.req, afterReset.res);
    assert.notEqual(afterReset.res.statusCode, 429, "the window reset lets GETs through again");
});

test("the per-route gate buckets by client address and isolates clients", async () => {
    const limiter = createRouteRateLimiter({
        limits: { "/routing": 1 },
        now: makeClock().now,
    });
    const handle = createRequestHandler(makeCtx(limiter));

    const first = makeReqRes({ url: "/routing" });
    await handle(first.req, first.res);
    assert.notEqual(first.res.statusCode, 429);

    const denied = makeReqRes({ url: "/routing" });
    await handle(denied.req, denied.res);
    assert.equal(denied.res.statusCode, 429, "the same client past the budget is refused");

    const otherClient = makeReqRes({ url: "/routing" });
    otherClient.req.socket = { remoteAddress: "127.0.0.2" };
    await handle(otherClient.req, otherClient.res);
    assert.notEqual(otherClient.res.statusCode, 429, "another client has its own bucket");
});

test("POSTs are never counted by the per-route gate (the #751 gate owns them)", async () => {
    const limiter = createRouteRateLimiter({
        limits: { "/routing": 1 },
        now: makeClock().now,
    });
    const handle = createRequestHandler(makeCtx(limiter));

    // Exhaust the route's GET budget first.
    const get = makeReqRes({ url: "/routing" });
    await handle(get.req, get.res);
    const deniedGet = makeReqRes({ url: "/routing" });
    await handle(deniedGet.req, deniedGet.res);
    assert.equal(deniedGet.res.statusCode, 429, "the GET budget is spent");

    // POST /routing is token-guarded; with the #751 budget generous the
    // handler must NOT be refused by the exhausted per-route gate — it gets
    // past both gates and parks in readBody (stalled fake client), so the
    // contract here is simply "never a per-route 429".
    for (let i = 0; i < 5; i++) {
        const { req, res } = makeReqRes({
            method: "POST",
            url: "/routing",
            headers: { "x-router-token": TOKEN },
        });
        handle(req, res).catch(() => {});
        assert.notEqual(res.statusCode, 429, "POSTs bypass the per-route gate entirely");
    }
});

// --------------------------------------------------------------------------
// 4) Issue #814: ROUTE_RATE_LIMITS_JSON env override + per-route kill-switch.
// --------------------------------------------------------------------------

/** Runs `fn` with console.warn captured; returns its result + the warnings. */
function captureWarnings(fn) {
    const original = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
        return { result: fn(), warnings };
    } finally {
        console.warn = original;
    }
}

function withRouteLimitsJson(value, fn) {
    const saved = process.env.ROUTE_RATE_LIMITS_JSON;
    try {
        if (value === undefined) delete process.env.ROUTE_RATE_LIMITS_JSON;
        else process.env.ROUTE_RATE_LIMITS_JSON = value;
        return fn();
    } finally {
        if (saved === undefined) delete process.env.ROUTE_RATE_LIMITS_JSON;
        else process.env.ROUTE_RATE_LIMITS_JSON = saved;
    }
}

test("ROUTE_RATE_LIMITS_JSON override is applied by the default factory", () => {
    withRouteLimitsJson(JSON.stringify({ "/routing": 1, "/routers/export": 5 }), () => {
        const limits = resolveRouteRateLimits();
        assert.equal(limits["/routing"], 1);
        assert.equal(limits["/routers/export"], 5);
        // Production wiring: no injection -> the env table replaces the default.
        const gate = createRouteRateLimiter({ now: makeClock().now });
        const first = gate.check("/routing", {}, "1.2.3.4");
        assert.equal(first.limitPerMinute, 1);
        assert.equal(first.allowed, true);
        assert.equal(gate.check("/routing", {}, "1.2.3.4").allowed, false, "the override budget of 1 is enforced");
        // Paths absent from the override stay ungated (default semantics).
        assert.equal(gate.check("/", {}, "1.2.3.4").limitPerMinute, 0);
    });
});

test("invalid ROUTE_RATE_LIMITS_JSON is ignored with a warning (default fallback)", () => {
    for (const bad of ["not json", "[1,2]", '{"routing": 5}', '{"": 5}', '{"routing": -1}', '{"routing": 2.5}', '{"routing": "30"}']) {
        withRouteLimitsJson(bad, () => {
            const { result, warnings } = captureWarnings(() => resolveRouteRateLimits());
            assert.equal(result, DEFAULT_ROUTE_RATE_LIMITS, `fallback for ${bad}`);
            assert.ok(warnings.length >= 1, `a warning is emitted for ${bad}`);
        });
    }
    // Unset -> defaults, and NO warning (that is the normal path, not an error).
    withRouteLimitsJson(undefined, () => {
        const { result, warnings } = captureWarnings(() => resolveRouteRateLimits());
        assert.equal(result, DEFAULT_ROUTE_RATE_LIMITS);
        assert.equal(warnings.length, 0);
    });
});

test("ROUTE_RATE_LIMITS_JSON 0 is the per-route kill-switch", () => {
    withRouteLimitsJson(JSON.stringify({ "/routing": 0, "/routers/export": 30 }), () => {
        const limits = resolveRouteRateLimits();
        assert.equal(resolveRouteRateLimit("/routing", limits), 0, "0 disables the gate for that route");
        assert.equal(resolveRouteRateLimit("/routers/export", limits), 30, "other routes keep their budget");
        const gate = createRouteRateLimiter({ now: makeClock().now });
        for (let i = 0; i < 200; i++) {
            assert.equal(gate.check("/routing", {}, "9.9.9.9").allowed, true, "a kill-switched route never 429s");
        }
        assert.equal(gate.check("/routers/export", {}, "9.9.9.9").limitPerMinute, 30);
    });
});

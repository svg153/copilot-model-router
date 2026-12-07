// Issue #586: cover the #278 request-timeout gate with an INJECTED clock —
// no real timers, no sockets. REQUEST_TIMEOUT_ERROR / REQUEST_TIMED_OUT used
// to be referenced by zero tests: a regression could silently mask a
// timeout/DoS condition. createRequestHandler now accepts an optional
// `scheduleTimeout` scheduler (default: req.setTimeout, production unchanged),
// so these tests arm/fire the gate deterministically and assert the contract:
//   - the gate is armed with requestTimeoutMs for non-SSE requests;
//   - exceeding the budget marks req[REQUEST_TIMED_OUT] (server.mjs uses it to
//     swallow the resulting disconnect as expected, not as a server failure);
//   - the client gets the sanitized 408 carrying REQUEST_TIMEOUT_ERROR and
//     no-store, and the socket is destroyed;
//   - an already-started response is never overwritten;
//   - a finished response disarms the gate, SSE /events is exempt, and a
//     non-positive budget never arms it.
// Same COPILOT_HOME isolation as request-timeout.test.mjs: a throwaway
// directory, import after fixing the env.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-586-"));
process.env.COPILOT_HOME = home;

const { createRequestHandler } = await import("../server/routes.mjs");
const { REQUEST_TIMEOUT_ERROR, REQUEST_TIMED_OUT } = await import("../server/http.mjs");

after(async () => {
    await removeTempDir(home);
});

const TOKEN = "test-token-586";
const BUDGET_MS = 5_000;

function makeCtx(scheduleTimeout, overrides = {}) {
    return {
        entry: { token: TOKEN, clients: new Set(), boundPort: undefined },
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "2026-12-07T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        reportUnexpected: () => {},
        notifyAfterPersist: async () => {},
        withDegraded: async (fn) => fn(),
        broadcastRoutersDepth: () => {},
        requestTimeoutMs: BUDGET_MS,
        scheduleTimeout,
        sseMaxConnections: 4,
        sseHeartbeatMs: 1_000,
        sseRetryMs: 1_000,
        vendorDir: join(home, "vendor"),
        ...overrides,
    };
}

/** Scheduler double: records (req, ms, callback) instead of arming a timer. */
function makeFakeScheduler() {
    const armed = [];
    return {
        armed,
        scheduleTimeout: (idleReq, ms, onTimeout) => armed.push({ req: idleReq, ms, onTimeout }),
    };
}

/**
 * Fake req/res pair. req.setTimeout records the call but never schedules a
 * real timer, so any production code path that reaches for Node timers is
 * observed (and never actually waited on). res.end emits "finish" like the
 * real ServerResponse.
 */
function makeReqRes({ method = "POST", url = "/routing", headers = {} } = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { host: "127.0.0.1:9", ...headers };
    req.socketTimerCalls = [];
    req.destroyed = false;
    req.setTimeout = (ms, onTimeout) => {
        req.socketTimerCalls.push({ ms, onTimeout });
    };
    req.destroy = () => {
        req.destroyed = true;
    };

    const res = new EventEmitter();
    res.headersSent = false;
    res.statusCode = undefined;
    res.responseHeaders = undefined;
    res.bodyChunks = [];
    res.writeHead = (status, headers) => {
        res.headersSent = true;
        res.statusCode = status;
        res.responseHeaders = headers;
    };
    res.end = (body) => {
        if (body !== undefined) res.bodyChunks.push(String(body));
        res.emit("finish");
    };
    return { req, res };
}

/**
 * Kick off `handle` for a request whose body never completes (readBody stays
 * pending, exactly like a stalled client) and swallow the eventual rejection
 * so a dangling handler can never surface as an unhandled rejection.
 */
function startStalled(handle, req, res) {
    const pending = handle(req, res);
    pending.catch(() => {});
    return pending;
}

// --------------------------------------------------------------------------
// 1) The gate is armed with the injected budget — no real timers involved.
// --------------------------------------------------------------------------

test("arms the idle gate through the injected scheduler with requestTimeoutMs", async () => {
    const scheduler = makeFakeScheduler();
    const handle = createRequestHandler(makeCtx(scheduler.scheduleTimeout));
    const { req, res } = makeReqRes({ headers: {} }); // missing token -> fast 403

    await handle(req, res);

    // The 403 completes the response, so the gate is armed AND disarmed.
    assert.equal(scheduler.armed.length, 2, "one arm plus the finish disarm for a non-SSE request");
    assert.equal(scheduler.armed[0].req, req);
    assert.equal(scheduler.armed[0].ms, BUDGET_MS, "armed with the configured idle budget");
    assert.equal(typeof scheduler.armed[0].onTimeout, "function");
    assert.equal(scheduler.armed[1].ms, 0, "the completed 403 disarms the gate");
    assert.deepEqual(req.socketTimerCalls, [], "production req.setTimeout path is not used when injected");
    assert.equal(res.statusCode, 403, "the missing-token guard still answers");
});

// --------------------------------------------------------------------------
// 2) Budget exceeded: REQUEST_TIMED_OUT + sanitized 408 + socket destroyed.
// --------------------------------------------------------------------------

test("exceeding the budget marks REQUEST_TIMED_OUT and sends the sanitized 408", async () => {
    const scheduler = makeFakeScheduler();
    const handle = createRequestHandler(makeCtx(scheduler.scheduleTimeout));
    const { req, res } = makeReqRes({ headers: { "x-router-token": TOKEN } });

    startStalled(handle, req, res); // handler parks in readBody like a stalled client
    assert.equal(scheduler.armed.length, 1);
    scheduler.armed[0].onTimeout(); // fire the injected "clock"

    assert.equal(req[REQUEST_TIMED_OUT], true, "the request is marked so server.mjs ignores the disconnect");
    assert.equal(res.statusCode, 408, "the timed-out request gets a 408");
    assert.equal(res.responseHeaders["Cache-Control"], "no-store", "the 408 keeps the no-store contract");
    const payload = JSON.parse(res.bodyChunks.join(""));
    assert.equal(payload.error, REQUEST_TIMEOUT_ERROR, "the body is the sanitized timeout message");
    assert.ok(req.destroyed, "the socket is destroyed once the budget is blown");
    // sendJson -> res.end emits "finish", which disarms the gate through the
    // same injected scheduler (ms 0 = Node's "clear the socket timeout").
    const disarm = scheduler.armed.find((call) => call.ms === 0);
    assert.ok(disarm, "finishing the 408 disarms the idle gate");
});

// --------------------------------------------------------------------------
// 3) A response already on the wire is never overwritten by the timeout.
// --------------------------------------------------------------------------

test("a timeout after headers were sent still marks and destroys but writes nothing", async () => {
    const scheduler = makeFakeScheduler();
    const handle = createRequestHandler(makeCtx(scheduler.scheduleTimeout));
    const { req, res } = makeReqRes({ headers: { "x-router-token": TOKEN } });

    startStalled(handle, req, res);
    res.headersSent = true; // simulate a handler that already started replying
    scheduler.armed[0].onTimeout();

    assert.equal(req[REQUEST_TIMED_OUT], true);
    assert.ok(req.destroyed);
    assert.deepEqual(res.bodyChunks, [], "no 408 body is appended to a response already in flight");
});

// --------------------------------------------------------------------------
// 4) A healthy completed response disarms the gate.
// --------------------------------------------------------------------------

test("a finished response disarms the gate so keep-alive is never severed", async () => {
    const scheduler = makeFakeScheduler();
    const handle = createRequestHandler(makeCtx(scheduler.scheduleTimeout));
    const { req, res } = makeReqRes({ headers: {} }); // missing token -> 403 completes fast

    await handle(req, res);

    assert.equal(scheduler.armed.length, 2, "one arm plus one disarm");
    assert.equal(scheduler.armed[1].ms, 0, "res 'finish' clears the timer through the scheduler");
    assert.equal(typeof scheduler.armed[1].onTimeout, "undefined", "the disarm carries no callback");
});

// --------------------------------------------------------------------------
// 5) SSE /events is exempt: the request gate is never armed for it.
// --------------------------------------------------------------------------

test("SSE /events never arms the request idle gate", async () => {
    const scheduler = makeFakeScheduler();
    const handle = createRequestHandler(makeCtx(scheduler.scheduleTimeout));
    const { req, res } = makeReqRes({ method: "GET", url: "/events", headers: {} });

    await handle(req, res);

    assert.deepEqual(scheduler.armed, [], "the long-lived stream is exempt from the #278 gate");
    // sse.mjs defensively disarms any inherited socket timeout itself.
    assert.deepEqual(req.socketTimerCalls, [{ ms: 0, onTimeout: undefined }]);
    assert.equal(res.statusCode, 403, "the SSE token gate still answers an unauthenticated stream");
});

// --------------------------------------------------------------------------
// 6) A non-positive budget never arms the gate (kill-switch semantics).
// --------------------------------------------------------------------------

test("requestTimeoutMs <= 0 never arms the idle gate", async () => {
    const scheduler = makeFakeScheduler();
    const handle = createRequestHandler(makeCtx(scheduler.scheduleTimeout, { requestTimeoutMs: 0 }));
    const { req, res } = makeReqRes({ headers: {} });

    await handle(req, res);

    assert.deepEqual(scheduler.armed, [], "a zero budget disables the per-request timer");
    assert.equal(res.statusCode, 403);
});

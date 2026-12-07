// Issue #305: focused integration tests for server/sse.mjs.
//
// The SSE module is exercised directly (no HTTP server): broadcastRouting runs
// against fake writeable clients, and connect() runs against a fake req/res so
// the token gate, slot admission, and the connect/heartbeat/close lifecycle are
// observable in isolation. routing.mjs is only imported transitively (for the
// ClientError binding in http.mjs), so COPILOT_HOME is pointed at a temp dir for
// a clean, side-effect-free import.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-305-sse-"));
process.env.COPILOT_HOME = home;

const { broadcastRouting, connect, SSE_RETRY_MS } = await import("../server/sse.mjs");

after(async () => {
    await removeTempDir(home);
});

function newEntry(token = "tok") {
    return { clients: new Set(), heartbeats: new Map(), token };
}

class FakeRes extends EventEmitter {
    constructor() {
        super();
        this.statusCode = 0;
        this.headers = {};
        this.frames = [];
        this.headersSent = false;
        this.writableEnded = false;
    }
    writeHead(status, headers = {}) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        this.headersSent = true;
        return this;
    }
    write(chunk) {
        this.frames.push(String(chunk));
        return true;
    }
    end(chunk) {
        if (chunk != null) this.frames.push(String(chunk));
        this.writableEnded = true;
        return this;
    }
}

class FakeReq extends EventEmitter {
    // Issue #467: /events authenticates via the Authorization header now; the
    // fake carries whatever bearer the test wants (null => no header at all).
    constructor(authorization = null) {
        super();
        this.headers = authorization == null ? {} : { authorization };
    }
    setTimeout() {
        return this;
    }
}

// ============================== broadcastRouting ==============================

test("broadcastRouting writes a routing frame to every live client", () => {
    const entry = newEntry();
    const a = { writes: [], write(p) { this.writes.push(p); } };
    const b = { writes: [], write(p) { this.writes.push(p); } };
    entry.clients.add(a);
    entry.clients.add(b);
    broadcastRouting(entry, { roles: {} }, "abc123", 2);
    for (const c of [a, b]) {
        assert.equal(c.writes.length, 1);
        assert.match(c.writes[0], /^event: routing\ndata: /);
        const data = JSON.parse(c.writes[0].split("data: ")[1].trim());
        assert.equal(data.revision, "abc123");
        assert.equal(data.routersUndos, 2);
    }
});

test("broadcastRouting omits routersUndos when it is not a finite number", () => {
    const entry = newEntry();
    const c = { writes: [], write(p) { this.writes.push(p); } };
    entry.clients.add(c);
    broadcastRouting(entry, { roles: {} }, "rev", undefined);
    const data = JSON.parse(c.writes[0].split("data: ")[1].trim());
    assert.equal("routersUndos" in data, false);
});

test("broadcastRouting clamps a negative depth to zero", () => {
    const entry = newEntry();
    const c = { writes: [], write(p) { this.writes.push(p); } };
    entry.clients.add(c);
    broadcastRouting(entry, { roles: {} }, "rev", -5);
    const data = JSON.parse(c.writes[0].split("data: ")[1].trim());
    assert.equal(data.routersUndos, 0);
});

test("broadcastRouting drops and destroys a client whose write throws, keeping the rest", () => {
    const entry = newEntry();
    const broken = { destroyed: false, write() { throw new Error("write after end"); }, destroy() { this.destroyed = true; } };
    const healthy = { writes: [], write(p) { this.writes.push(p); } };
    entry.clients.add(broken);
    entry.clients.add(healthy);
    broadcastRouting(entry, { roles: {} }, "rev", 1);
    assert.ok(!entry.clients.has(broken), "the dead client is unregistered");
    assert.equal(broken.destroyed, true, "the dead socket is destroyed");
    assert.equal(healthy.writes.length, 1, "healthy clients still receive the frame");
});

// ================================== connect ==================================

// Issue #467: connect() reads the token from req.headers.authorization
// (Bearer scheme), not from the URL. The default args carry the good token.
function connectArgs(authorization = "Bearer tok", opts = {}) {
    const entry = newEntry();
    const req = new FakeReq(authorization);
    const res = new FakeRes();
    const options = { sseMaxConnections: 4, sseHeartbeatMs: 20_000, sseRetryMs: SSE_RETRY_MS, ...opts };
    return { entry, req, res, options };
}

test("connect refuses a bad token with 403 and never takes a slot", () => {
    const { entry, req, res, options } = connectArgs("Bearer nope");
    connect(entry, req, res, options);
    assert.equal(res.statusCode, 403);
    assert.equal(entry.clients.size, 0, "an unauthenticated request cannot occupy a slot");
});

test("connect refuses a request with no Authorization header at all (#467)", () => {
    const { entry, req, res, options } = connectArgs(null);
    connect(entry, req, res, options);
    assert.equal(res.statusCode, 403);
    assert.equal(entry.clients.size, 0, "the token gate runs before slot accounting");
});

test("connect refuses a non-Bearer Authorization scheme (#467)", () => {
    for (const header of ["Basic tok", "Bearer", "Bearer  tok2", "tok", "bearer-tok"]) {
        const { entry, req, res, options } = connectArgs(header);
        connect(entry, req, res, options);
        assert.equal(res.statusCode, 403, `refused: ${JSON.stringify(header)}`);
        assert.equal(entry.clients.size, 0);
    }
});

test("connect returns a plain 503 when the connection limit is reached", () => {
    const { entry, req, res, options } = connectArgs();
    entry.clients.add({});
    entry.clients.add({});
    options.sseMaxConnections = 2;
    connect(entry, req, res, options);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.match(res.frames.join(""), /SSE connection limit reached \(2\)/);
    assert.equal(entry.clients.size, 2, "the refused request did not add a client");
});

test("connect opens the stream, emits the retry hint and registers the client + heartbeat", () => {
    const { entry, req, res, options } = connectArgs();
    connect(entry, req, res, options);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Content-Type"], "text/event-stream");
    assert.equal(res.headers["Connection"], "keep-alive");
    assert.equal(res.headers["X-Accel-Buffering"], "no");
    assert.match(res.frames[0], /^retry: \d+\n\n: connected\n\n$/);
    assert.ok(entry.clients.has(res), "the live stream occupies a slot");
    assert.ok(entry.heartbeats.has(res), "a heartbeat timer is registered for the slot");
    clearInterval(entry.heartbeats.get(res));
});

test("closing the request frees the slot and clears the heartbeat", () => {
    const { entry, req, res, options } = connectArgs();
    connect(entry, req, res, options);
    assert.equal(entry.clients.size, 1);
    req.emit("close");
    assert.equal(entry.clients.size, 0, "the slot is released on close");
    assert.equal(entry.heartbeats.size, 0, "no timer is left running for a dead socket");
});

test("a response error (async broken pipe) also drops the client without throwing", () => {
    const { entry, req, res, options } = connectArgs();
    connect(entry, req, res, options);
    res.emit("error", new Error("ECONNRESET"));
    assert.equal(entry.clients.size, 0);
    assert.equal(entry.heartbeats.size, 0);
});

test("heartbeat writes a ping while alive and self-drops once the socket is ended", async () => {
    const { entry, req, res, options } = connectArgs("Bearer tok", { sseHeartbeatMs: 5 });
    connect(entry, req, res, options);
    const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const before = res.frames.length;
    await sleep(30); // let a few heartbeat ticks run against the live socket
    assert.ok(res.frames.slice(before).some((f) => f === ": ping\n\n"), "a heartbeat ping was emitted");
    res.writableEnded = true;
    await sleep(30);
    assert.equal(entry.clients.has(res), false, "an ended socket is dropped on the next tick");
    assert.equal(entry.heartbeats.size, 0, "the timer is cleared when the client self-drops");
});

// ==================== Issue #360: guaranteed heartbeat cleanup ====================

// A request-side network error (reset before 'close' would fire) must drop the
// client and clear the heartbeat: this path had no listener at all before #360.
test("a request error drops the client and clears the heartbeat", () => {
    const { entry, req, res, options } = connectArgs();
    connect(entry, req, res, options);
    assert.equal(entry.heartbeats.size, 1);
    req.emit("error", new Error("ECONNRESET"));
    assert.equal(entry.clients.size, 0, "the slot is released on a request-side error");
    assert.equal(entry.heartbeats.size, 0, "no heartbeat timer survives the error");
});

// The cleanup is idempotent: every exit event firing back-to-back (the real
// ordering on a reset socket: req error, req close, res close/error) must not
// throw and must leave nothing registered.
test("repeated exit events are idempotent and leave no slot or timer behind", () => {
    const { entry, req, res, options } = connectArgs();
    connect(entry, req, res, options);
    req.emit("error", new Error("ECONNRESET"));
    req.emit("close");
    res.emit("error", new Error("EPIPE"));
    req.emit("close");
    assert.equal(entry.clients.size, 0);
    assert.equal(entry.heartbeats.size, 0);
});

// If the stream setup itself throws after the heartbeat exists (e.g. a socket
// that dies while the first frames are written), connect must unwind: free the
// slot, clear the interval, and rethrow so the caller still answers its generic
// 500. Asserted with real timers: no interval created during connect survives.
test("a throw during stream setup leaves no heartbeat timer running", () => {
    const { entry, req, res, options } = connectArgs();
    const live = new Set();
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = (...args) => {
        const timer = realSet(...args);
        live.add(timer);
        return timer;
    };
    globalThis.clearInterval = (timer) => {
        live.delete(timer);
        return realClear(timer);
    };
    res.write = () => {
        throw new Error("write after end");
    };
    try {
        assert.throws(() => connect(entry, req, res, options), /write after end/);
        assert.equal(entry.clients.size, 0, "the failed connect frees its slot");
        assert.equal(entry.heartbeats.size, 0, "the failed connect registers no heartbeat");
        assert.equal(live.size, 0, "no interval created by connect is still running");
    } finally {
        globalThis.setInterval = realSet;
        globalThis.clearInterval = realClear;
        for (const timer of live) realClear(timer);
    }
});

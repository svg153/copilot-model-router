// Issue #163: SSE hardening on /events — connection limit, heartbeat and
// guaranteed cleanup. Issue #177: the over-limit reply is a clean 503 (NOT an
// event stream) and the reconnect/backoff policy lives in the client.
// Issue #197: /events is token-gated and the gate runs before slot
// accounting, so unauthenticated processes cannot exhaust the pool; the token
// never reaches the logs. Issue #467 moved the token out of the URL: it now
// rides in the `Authorization: Bearer …` header (the fetch-based client can
// send custom headers; EventSource could not), so a correct ?token= query
// param alone is NOT authentication anymore.
//
//   1. At most sseMaxConnections (default 4) live streams: the next one is
//      refused with 503 (no-store, no CORS headers). A non-200 is fatal to the
//      fetch-based client (it never parses the body), so the server must NOT
//      pretend the client can be nudged with a `retry:` frame; the client
//      (client-actions.mjs) owns an exponential backoff (~60s cap, reset on
//      open) that is verified by the client-side tests below.
//   2. req.on("close") frees the slot: connect 4, close 1, a new client gets in.
//   3. Heartbeat comment frames (": ping") are emitted on the configured
//      interval, and every exit path clears the interval: closing all streams
//      leaves entry.heartbeats empty (no timer/fd leak).
import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createContext, runInContext } from "node:vm";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so routing.mjs resolves ARTIFACTS to a throwaway dir.
const home = await mkdtemp(join(tmpdir(), "model-router-163-sse-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const { startServer, formatErrorForLog } = await import("../server.mjs");

const stubCatalog = {
    providers: [
        {
            id: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Textual content of every extension-channel log line produced in this file. */
const logLines = [];

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 20 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(intervalMs);
    }
    return predicate();
}

function serverDeps(overrides = {}) {
    return {
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        // Issue #197: the extension log channel is recorded (in the exact shape
        // the extension would write it) so the "token never reaches the logs"
        // assertions see every failure the servers in this file report.
        logError: (error) => {
            logLines.push(formatErrorForLog(error));
        },
        ...overrides,
    };
}

// Open an SSE stream via raw http (fetch keeps keep-alive sockets pooled,
// which could serialize our concurrent connections). Resolves once response
// headers arrive; frames accumulate on `stream.chunks`.
// Issue #467: /events is token-gated via the Authorization header, so the
// default request carries `Bearer <token>` there. Pass { path } / { auth } to
// probe the unauthenticated / wrong-token / legacy-query-param variants.
function openStream(entry, opts = {}) {
    return new Promise((resolve, reject) => {
        const { port } = new URL(entry.url);
        const path = opts.path ?? "/events";
        const auth = opts.auth === undefined ? `Bearer ${entry.token}` : opts.auth;
        const headers = auth ? { Authorization: auth } : {};
        const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
            const stream = { req, res, chunks: [], status: res.statusCode, headers: res.headers };
            res.setEncoding("utf8");
            res.on("data", (c) => stream.chunks.push(c));
            // A closed stream must never crash the test process.
            res.on("error", () => {});
            req.on("error", () => {});
            resolve(stream);
        });
        req.on("error", reject);
        req.end();
    });
}

function closeStream(stream) {
    stream.req.destroy();
    stream.res.destroy();
}

async function post(entry, path, body) {
    const res = await fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
}

let entry;
const held = [];

before(async () => {
    // Default limit (4); the 20s heartbeat never fires during these tests, so
    // only connect/close frames flow through the streams.
    entry = await startServer(serverDeps());
});

after(async () => {
    for (const stream of held.splice(0)) closeStream(stream);
    await closeServer(entry);
    await removeTempDir(home);
});

test("over-limit /events replies a clean 503 (not an event stream); live clients keep receiving", async () => {
    for (let i = 0; i < 4; i += 1) held.push(await openStream(entry));
    assert.ok(
        await waitFor(() => entry.clients.size === 4),
        `4 live streams registered (got ${entry.clients.size})`
    );

    const rejected = await openStream(entry);
    try {
        assert.equal(rejected.status, 503, "the 5th connection is refused, not queued");
        assert.equal(rejected.headers["cache-control"], "no-store", "#107 no-store contract holds");
        // Issue #177: the refusal must NOT be an event stream and must NOT carry
        // a `retry:` frame — a non-200 is fatal to EventSource, so the body is
        // never parsed and any "hint" would be silently dropped.
        assert.doesNotMatch(rejected.headers["content-type"] ?? "", /text\/event-stream/, "the refusal is not an event stream (#177)");
        for (const name of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]) {
            assert.equal(rejected.headers[name], undefined, `no CORS header on the refusal (${name})`);
        }

        const gotBody = await waitFor(() => rejected.chunks.join("").includes("SSE connection limit reached"));
        assert.ok(gotBody, "the refusal states the policy");
        assert.doesNotMatch(rejected.chunks.join(""), /retry:/, "the refusal carries no retry: hint (backoff lives in the client)");
    } finally {
        closeStream(rejected);
    }

    // The already-connected clients are untouched and still receive a broadcast.
    const out = await post(entry, "routing", { roles: { plan: { model: "custom/flash" } } });
    assert.equal(out.status, 200, "a live broadcast after a refusal must not degrade the save (#120)");
    assert.ok(
        await waitFor(() => held.every((s) => s.chunks.join("").includes("event: routing"))),
        "all 4 live clients received the routing broadcast"
    );
});

test("closing one connection frees the slot for a new one (req.on close cleanup)", async () => {
    assert.equal(entry.clients.size, 4, "still at the limit from the previous test");
    closeStream(held.shift());
    assert.ok(
        await waitFor(() => entry.clients.size === 3),
        `the closed stream unregistered (got ${entry.clients.size})`
    );

    const fresh = await openStream(entry);
    held.push(fresh);
    assert.equal(fresh.status, 200, "a freed slot admits the next connection");
    assert.ok(
        await waitFor(() => entry.clients.size === 4),
        "the new stream occupies the freed slot"
    );
});

test("closing a stream clears its heartbeat timer (no interval/fd leak)", async () => {
    // Every live response object has an entry in the timer registry...
    assert.equal(entry.heartbeats.size, entry.clients.size, "each live stream owns exactly one heartbeat");
    while (held.length) closeStream(held.shift());
    assert.ok(
        await waitFor(() => entry.clients.size === 0),
        `all streams unregistered (got ${entry.clients.size})`
    );
    assert.ok(
        await waitFor(() => entry.heartbeats.size === 0),
        `all heartbeat timers cleared (got ${entry.heartbeats.size})`
    );
});

test("clients pruned outside the close path leave no timer behind (self-heal guard)", async () => {
    // (a) broadcastRouting (#127) drops a dead client by deleting it from
    // entry.clients only: an entry never opened through /events has no timer,
    // and the registry must tolerate that.
    const broken = { write() { throw new Error("write after end"); }, destroy() {} };
    entry.clients.add(broken);
    try {
        const out = await post(entry, "routing", { roles: { plan: { model: "custom/plan" } } });
        assert.equal(out.status, 200, "a dead fake client does not 500 the save (#127)");
        assert.ok(await waitFor(() => !entry.clients.has(broken)), "the dead client was pruned from the slots");
    } finally {
        entry.clients.delete(broken);
    }

    // (b) A live stream deleted from entry.clients by another code path keeps
    // no orphan timer: the heartbeat tick notices the missing slot and clears
    // its own interval.
    const fast = await startServer(serverDeps({ sseHeartbeatMs: 60 }));
    let stream;
    try {
        stream = await openStream(fast);
        assert.ok(
            await waitFor(() => fast.clients.size === 1 && fast.heartbeats.size === 1),
            "stream registered with a timer"
        );
        // entry.clients holds the server-side ServerResponse (not the test's
        // client-side IncomingMessage): delete exactly what the tick iterates.
        const serverRes = [...fast.clients][0];
        fast.clients.delete(serverRes); // simulate a foreign prune (broadcast-style)
        assert.ok(
            await waitFor(() => fast.heartbeats.size === 0, { timeoutMs: 3000 }),
            "the next heartbeat tick self-healed: no orphan timer after an external prune"
        );
    } finally {
        if (stream) closeStream(stream);
        await closeServer(fast);
    }
});

test("heartbeat frames reach a live client on the configured interval", async () => {
    const fast = await startServer(serverDeps({ sseHeartbeatMs: 80 }));
    let stream;
    try {
        stream = await openStream(fast);
        const gotOpen = await waitFor(() => stream.chunks.join("").includes(": connected"));
        assert.ok(gotOpen, "the connect frame (with the normal retry hint) arrives first");
        assert.match(stream.chunks.join(""), /^retry: 3000\n\n: connected\n\n/, "default 3s reconnect hint is documented policy");
        const gotPing = await waitFor(() => stream.chunks.join("").includes(": ping"), { timeoutMs: 3000 });
        assert.ok(gotPing, "the periodic : ping heartbeat frame was emitted");
        assert.ok(fast.heartbeats.size === 1, "the live stream owns exactly one heartbeat timer");

        // A hard close releases both the slot and the timer.
        closeStream(stream);
        stream = null;
        assert.ok(await waitFor(() => fast.clients.size === 0), "closed stream freed its slot");
        assert.ok(await waitFor(() => fast.heartbeats.size === 0), "closed stream cleared its timer");
    } finally {
        if (stream) closeStream(stream);
        await closeServer(fast);
    }
});

test("dead-but-not-yet-closed clients are pruned by the heartbeat write failure", async () => {
    const fast = await startServer(serverDeps({ sseHeartbeatMs: 60 }));
    let stream;
    try {
        stream = await openStream(fast);
        assert.ok(await waitFor(() => fast.clients.size === 1), "stream registered");
        // Simulate a half-dead socket on the server side: the registered
        // ServerResponse refuses writes but never emits close (proxy
        // black-hole). The heartbeat write must throw and dropClient must
        // release the slot and clear the timer.
        const serverRes = [...fast.clients][0];
        serverRes.write = () => {
            throw new Error("write after end");
        };
        assert.ok(
            await waitFor(() => fast.clients.size === 0, { timeoutMs: 3000 }),
            "the heartbeat pruned the zombie client instead of holding its slot forever"
        );
        assert.equal(fast.heartbeats.size, 0, "the pruned client left no timer behind");
    } finally {
        if (stream) closeStream(stream);
        await closeServer(fast);
    }
});

// --- Issue #197 + #467: /events is token-gated, gate runs before slots --------
// Any loopback process could previously park `sseMaxConnections` idle GET
// /events streams and leave the real canvas on a permanent 503. The stream
// demands the same per-instance token the POST mutations use, and (since
// #467) only via the `Authorization: Bearer …` header — a correct ?token=
// query param is NOT authentication. An unauthenticated request is refused
// WITHOUT touching entry.clients, so the pool can only be filled by a client
// that already knows the secret.

test("issue #197: GET /events without a token is 403 and consumes no SSE slot", async () => {
    const srv = await startServer(serverDeps());
    const heldLocal = [];
    try {
        for (const path of ["/events", "/events?token=", "/events?other=1"]) {
            const stream = await openStream(srv, { path, auth: null });
            heldLocal.push(stream);
            assert.equal(stream.status, 403, `GET ${path} is refused before admission`);
            assert.equal(stream.headers["cache-control"], "no-store", "#107 no-store contract holds");
            for (const name of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]) {
                assert.equal(stream.headers[name], undefined, `no CORS header (${name})`);
            }
        }
        // Issue #467: the legacy query-param transport is dead — even the
        // CORRECT token in ?token= is refused when the header is missing.
        const legacy = await openStream(srv, { path: `/events?token=${srv.token}`, auth: null });
        heldLocal.push(legacy);
        assert.equal(legacy.status, 403, "a correct ?token= query param no longer authenticates (#467)");
        assert.equal(srv.clients.size, 0, "unauthenticated requests never occupy a slot");
        assert.equal(srv.heartbeats.size, 0, "refusals never leave a heartbeat timer");

        // A legitimate client still gets in, with the token in the header.
        const authed = await openStream(srv);
        heldLocal.push(authed);
        assert.equal(authed.status, 200, "the Authorization header is what unlocks the stream");
        assert.ok(await waitFor(() => srv.clients.size === 1), "the authenticated stream took a slot");
    } finally {
        for (const stream of heldLocal.splice(0)) closeStream(stream);
        await closeServer(srv);
    }
});

test("issue #197: a wrong token is refused like a missing one and never echoes the secret", async () => {
    const srv = await startServer(serverDeps());
    let stream;
    try {
        stream = await openStream(srv, { auth: "Bearer deadbeefdeadbeefdeadbeefdeadbeef" });
        assert.equal(stream.status, 403, "a guessed token is rejected");
        assert.equal(srv.clients.size, 0, "a rejected token does not consume a slot");
        const body = stream.chunks.join("");
        await waitFor(() => body.length > 0);
        assert.ok(!stream.chunks.join("").includes(srv.token), "the refusal never carries the instance token");
        // The 403 body is a plain JSON error (not an event stream) so the
        // canvas-side fetch client treats it as fatal and backs off.
        assert.doesNotMatch(stream.headers["content-type"] ?? "", /text\/event-stream/);
    } finally {
        if (stream) closeStream(stream);
        await closeServer(srv);
    }
});

test("issue #197: even at the limit, unauthenticated requests get 403 (not 503) and free slots", async () => {
    const srv = await startServer(serverDeps());
    const live = [];
    try {
        for (let i = 0; i < 4; i += 1) live.push(await openStream(srv));
        assert.ok(await waitFor(() => srv.clients.size === 4), `4 authenticated streams live (got ${srv.clients.size})`);

        const anonymous = await openStream(srv, { path: "/events", auth: null });
        live.push(anonymous);
        assert.equal(anonymous.status, 403, "authentication is checked before admission control");

        const full = await openStream(srv);
        live.push(full);
        assert.equal(full.status, 503, "an authenticated 5th client still hits the documented limit");
        assert.equal(srv.clients.size, 4, "neither refusal registered a client");
    } finally {
        for (const stream of live.splice(0)) closeStream(stream);
        await closeServer(srv);
    }
});

test("issue #197: the SSE token never reaches the extension log nor the stderr fallback", async () => {
    // (a) full lifecycle on a logging server: refusals, a live stream, a
    //     broadcast and a clean close must not put the secret in any line.
    const before = logLines.length;
    const srv = await startServer(serverDeps());
    let stream;
    try {
        const anon = await openStream(srv, { path: "/events", auth: null });
        closeStream(anon);
        stream = await openStream(srv);
        await waitFor(() => srv.clients.size === 1);
        await post(srv, "routing", { roles: { plan: { model: "custom/flash" } } });
        closeStream(stream);
        stream = null;
        await waitFor(() => srv.clients.size === 0);
        assert.ok(
            logLines.slice(before).every((line) => !line.includes(srv.token)),
            `extension log lines never embed the token: ${JSON.stringify(logLines.slice(before))}`
        );

        // (b) the #108 fallback (no injected logger) writes through console.error,
        //     and the #144 formatter redacts URL query params: a failure whose
        //     message quotes the SSE URL must log the shape, not the secret.
        const boom = new Error(`stream failed at http://127.0.0.1:1/events?token=${srv.token}&x=1`);
        assert.ok(!formatErrorForLog(boom).includes(srv.token), "formatErrorForLog redacts ?token=");
        assert.match(formatErrorForLog(boom), /token=<redacted>/, "the redaction keeps the line diagnosable");

        const written = [];
        const originalError = console.error;
        console.error = (...args) => written.push(args.join(" "));
        try {
            // A stand-in secret with the same shape as a minted token, thrown
            // through the URL-shaped message of a degraded post-persist step.
            const probeToken = randomBytes(16).toString("hex");
            const silent = await startServer({
                ...serverDeps(),
                logError: undefined,
                applySubagentSettings: async () => {
                    throw new Error(`could not push, url /events?token=${probeToken}&x=1`);
                },
            });
            try {
                const res = await fetch(`${silent.url}routing`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Router-Token": silent.token },
                    body: JSON.stringify({ roles: { plan: { model: "custom/plan" } } }),
                });
                assert.equal(res.status, 200, "a degraded post-persist step still answers 200 (#120)");
                assert.ok(
                    written.every((line) => !line.includes(probeToken) && !line.includes(silent.token)),
                    `the stderr fallback redacts ?token= and never leaks the instance token: ${JSON.stringify(written)}`
                );
            } finally {
                await closeServer(silent);
            }
        } finally {
            console.error = originalError;
        }
        assert.ok(written.length > 0, "the stderr fallback recorded the unexpected failure");
    } finally {
        if (stream) closeStream(stream);
        await closeServer(srv);
    }
});


// A rejected /events client gets a fatal non-200: the fetch-based client
// (#467) never opens the body and the backoff takes over. client-actions.mjs
// owns an exponential backoff capped at ~60s, reset on a successful open. Two
// layers of verification:
//   (a) the pure delay function, and
//   (b) the full connectEvents flow against a mock fetch(): a fatal response
//       discards the stream and schedules a growing retry; a successful open
//       resets the counter.

// Slice the Issue #177 block out of the embedded CLIENT_ACTIONS string so we
// exercise the real shipped code, not a copy.
const { CLIENT_ACTIONS } = await import("../renderer/client-actions.mjs");
const SSE_BLOCK_START = CLIENT_ACTIONS.indexOf("// Issue #177");
assert.ok(SSE_BLOCK_START >= 0, "the Issue #177 SSE block must be present in CLIENT_ACTIONS");
const SSE_CLIENT_CODE = CLIENT_ACTIONS.slice(SSE_BLOCK_START);

// Issue #467: fetch() replaced EventSource, so the mock records one "source"
// per fetch call with accept/refuse/networkError controls and a stream the
// test can push frames into. The client's promise chain runs on microtasks,
// so tests `await flush()` before asserting.
const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeSseSandbox(opts = {}) {
    const state = { sources: [], scheduled: [], cleared: [], listeners: {} };
    function fetchStub(url, init) {
        const src = {
            url,
            headers: (init && init.headers) || {},
            signal: init ? init.signal : undefined,
            settled: false,
        };
        src.promise = new Promise((resolve, reject) => {
            src._resolve = (value) => { src.settled = true; resolve(value); };
            src._reject = (error) => { src.settled = true; reject(error); };
        });
        src.accept = (status = 200) => src._resolve({
            ok: status >= 200 && status < 300,
            status,
            body: new ReadableStream({ start: (controller) => { src.streamController = controller; } }),
        });
        src.refuse = (status = 503) => src._resolve({ ok: false, status, body: null });
        src.networkError = (message = "network down") => src._reject(new Error(message));
        src.pushFrame = (text) => src.streamController.enqueue(new TextEncoder().encode(text));
        src.end = () => src.streamController.close();
        src.failStream = (error = new Error("stream blew up")) => src.streamController.error(error);
        state.sources.push(src);
        return src.promise;
    }
    const sandbox = {
        fetch: fetchStub,
        AbortController,
        TextDecoder,
        setTimeout: (fn, ms) => {
            const id = state.scheduled.length + 1;
            state.scheduled.push({ id, fn, ms });
            return id;
        },
        clearTimeout: (id) => {
            state.cleared.push(id);
            const timer = state.scheduled.find((t) => t.id === id);
            if (timer) timer.cancelled = true;
        },
        // Issue #194: connectEvents registra sus handlers de ciclo de vida aqui.
        window: { addEventListener: (type, fn) => { state.listeners[type] = fn; } },
        // Globals the client reads; kept inert for these reconnect tests.
        // Issue #467: ROUTER_TOKEN feeds the Authorization header, never the URL.
        ROUTER_TOKEN: opts.routerToken ?? "a1b2c3d4e5f60718293a4b5c6d7e8f90",
        dirty: false,
        state: null,
        savedRouting: null,
        routingRevision: "",
        cloneConfig: (x) => x,
        renderAll: () => {},
        console,
    };
    createContext(sandbox);
    runInContext(SSE_CLIENT_CODE, sandbox);
    return { sandbox, state };
}

test("client sseReconnectDelayMs grows exponentially and caps at 60s (#177)", () => {
    const { sandbox } = makeSseSandbox();
    const delay = sandbox.sseReconnectDelayMs;
    assert.equal(typeof delay, "function", "the pure delay helper is exported on the client global");
    assert.equal(delay(1), 1000, "first retry at 1s");
    assert.equal(delay(2), 2000, "second retry at 2s");
    assert.equal(delay(3), 4000, "third retry at 4s");
    assert.equal(delay(4), 8000);
    assert.equal(delay(5), 16000);
    assert.equal(delay(6), 32000);
    assert.equal(delay(7), 60000, "capped at 60s");
    assert.equal(delay(12), 60000, "stays capped for large attempts");
    assert.equal(delay(0), 1000, "non-positive attempts fall back to the first step");
});

test("a client rejected by the 503 discards the response and retries with backoff (#177/#467)", async () => {
    const { sandbox, state } = makeSseSandbox();
    assert.equal(state.sources.length, 1, "the client opened the first stream on boot");

    // Simulate the fatal rejection: the fetch promise resolves with !ok, the
    // client discards it and schedules the backoff, then the timer reopens.
    async function fatalFailure() {
        const src = state.sources[state.sources.length - 1];
        src.refuse(503);
        await flushMicrotasks();
        assert.ok(src.settled, "the client consumed (discarded) the rejected response");
        state.scheduled[state.scheduled.length - 1].fn();
        await flushMicrotasks();
    }

    await fatalFailure();
    assert.equal(state.sources.length, 2, "a rejected client reopened (it did not die)");
    assert.equal(state.scheduled[state.scheduled.length - 1].ms, 1000, "first backoff is 1s");

    await fatalFailure();
    assert.equal(state.scheduled[state.scheduled.length - 1].ms, 2000, "second backoff doubles to 2s");

    await fatalFailure();
    assert.equal(state.scheduled[state.scheduled.length - 1].ms, 4000, "third backoff is 4s");
});

test("a successful open resets the client backoff (#177/#467)", async () => {
    const { sandbox, state } = makeSseSandbox();

    const refuseAndReopen = async (src, status = 503) => {
        src.refuse(status);
        await flushMicrotasks();
        state.scheduled[state.scheduled.length - 1].fn();
        await flushMicrotasks();
    };

    // Two fatal responses: attempt climbs to 2 (delays 1000 then 2000).
    await refuseAndReopen(state.sources[0]);
    state.sources[1].refuse(503);
    await flushMicrotasks();
    assert.equal(state.scheduled[state.scheduled.length - 1].ms, 2000, "attempt 2 waits 2s");
    state.scheduled[state.scheduled.length - 1].fn(); // opens sources[2]
    await flushMicrotasks();

    // A successful open (200 + live body) resets the counter, so the next
    // failure is back to 1s.
    state.sources[2].accept(200);
    await flushMicrotasks();
    state.sources[2].end(); // the stream closes: done => fatal failure
    await flushMicrotasks();
    assert.equal(state.scheduled[state.scheduled.length - 1].ms, 1000, "backoff reset after a successful open");
});

// --- Issue #467: the client authenticates the stream ------------------------
// EventSource could not send headers, so #197 had to put the token in the URL.
// The fetch-based client sends `Authorization: Bearer …` instead: the secret
// stays out of logs, proxies and browser history. The server-side gate would
// lock every legitimate tab out if this ever regressed, so the shipped client
// code is exercised here.

test("the client opens /events with the instance token in the Authorization header (#467)", async () => {
    const { sandbox, state } = makeSseSandbox();
    const token = sandbox.ROUTER_TOKEN;
    assert.equal(state.sources.length, 1, "the client opened the stream on boot");
    assert.equal(state.sources[0].url, "/events", "the SSE URL never carries the token (#467)");
    assert.equal(
        state.sources[0].headers.Authorization,
        `Bearer ${token}`,
        "the token rides in the Authorization header the client already uses for POSTs"
    );

    // A reconnect (backoff) must keep authenticating: the header is rebuilt per open.
    state.sources[0].refuse(503);
    await flushMicrotasks();
    state.scheduled[state.scheduled.length - 1].fn();
    await flushMicrotasks();
    assert.equal(state.sources.length, 2, "the rejected client reopened");
    assert.equal(state.sources[1].headers.Authorization, `Bearer ${token}`, "reconnects keep the token");
    assert.equal(state.sources[1].url, "/events", "reconnects never put the token in the URL");
});

test("the token never lands in the URL, even one that would need encoding (#467)", () => {
    const { sandbox, state } = makeSseSandbox({ routerToken: "a b/c?d=e&f" });
    // sseUrl() is the pure builder the IIFE calls on every open.
    assert.equal(sandbox.sseUrl(), "/events", "sseUrl is a constant path");
    assert.equal(state.sources.length, 1, "booting still opened a stream");
    assert.equal(state.sources[0].url, "/events", "a secret-shaped token cannot break the URL");
    assert.equal(state.sources[0].headers.Authorization, "Bearer a b/c?d=e&f", "the raw token goes in the header");
});

// Issue #194: the page lifecycle handlers must cancel the pending backoff timer.
// The detailed behavioural tests live in test/renderer-flows/; this one
// pins that the handlers are registered on window from the shipped code.
test("connectEvents registers pagehide/unload lifecycle handlers (#194)", () => {
    const { state } = makeSseSandbox();
    const handlers = ["pagehide", "unload", "pageshow"];
    for (const type of handlers) {
        assert.equal(typeof state.listeners[type], "function", `${type} handler was never registered`);
    }
});

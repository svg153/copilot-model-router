// Issue #163: SSE hardening on /events — connection limit, heartbeat and
// guaranteed cleanup.
//
//   1. At most sseMaxConnections (default 4) live streams: the next one is
//      rejected with 429 (no-store, no CORS headers) delivered as an event
//      stream whose first frame carries the large `retry:` hint — the
//      documented anti reconnect-storm policy — while the already-connected
//      clients keep receiving broadcasts.
//   2. req.on("close") frees the slot: connect 4, close 1, a new client gets in.
//   3. Heartbeat comment frames (": ping") are emitted on the configured
//      interval, and every exit path clears the interval: closing all streams
//      leaves entry.heartbeats empty (no timer/fd leak).
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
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

const { startServer } = await import("../server.mjs");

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
        logError: () => {},
        ...overrides,
    };
}

// Open an SSE stream via raw http (fetch keeps keep-alive sockets pooled,
// which could serialize our concurrent connections). Resolves once response
// headers arrive; frames accumulate on `stream.chunks`.
function openStream(entry) {
    return new Promise((resolve, reject) => {
        const { port } = new URL(entry.url);
        const req = http.request({ host: "127.0.0.1", port, path: "/events", method: "GET" }, (res) => {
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

test("over-limit /events replies 429 with the non-retryable policy frame; live clients keep receiving", async () => {
    for (let i = 0; i < 4; i += 1) held.push(await openStream(entry));
    assert.ok(
        await waitFor(() => entry.clients.size === 4),
        `4 live streams registered (got ${entry.clients.size})`
    );

    const rejected = await openStream(entry);
    try {
        assert.equal(rejected.status, 429, "the 5th connection is refused, not queued");
        assert.equal(rejected.headers["cache-control"], "no-store", "#107 no-store contract holds");
        assert.match(rejected.headers["content-type"] ?? "", /text\/event-stream/, "the refusal is an event stream so EventSource honours the retry hint");
        for (const name of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]) {
            assert.equal(rejected.headers[name], undefined, `no CORS header on the refusal (${name})`);
        }

        const gotFrames = await waitFor(() => rejected.chunks.join("").includes("retry:"));
        assert.ok(gotFrames, "the refusal carries an SSE frame");
        const text = rejected.chunks.join("");
        assert.match(text, /^retry: 30000\n\n/, "the anti-storm retry hint is 30s (issue #163 AC4)");
        assert.match(text, /SSE connection limit reached \(4\)/, "the refusal states the policy");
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

// Issue #572: renderer backoff behavior under sustained SSE 503s.
// Saturates the server connection limit to force clean 503 replies (with
// no-store), then verifies the fetch-based renderer client applies exponential
// backoff and stops reconnecting after SSE_GIVE_UP_AFTER_FAILURES (no infinite
// loop). Uses two complementary seams:
//   (a) a real loopback server with sseMaxConnections=2 for the server-side
//       503 contract (status, no-store, no event-stream, no CORS), and
//   (b) mountSseClient (vm-mock harness) for the client-side backoff and
//       bounded-reconnection assertions without real network timing.
// Deterministic: no sleeps > 2s, Windows + Linux (os.tmpdir()).

import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "../suite-helpers.mjs";
import { mountSseClient, SSE_CLIENT_CODE } from "./helpers.mjs";

// ---------------------------------------------------------------------------
// Shared setup: isolated COPILOT_HOME + loopback server with low SSE limit
// ---------------------------------------------------------------------------

let home, entry;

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
    fetchedAt: "2026-12-07T00:00:00.000Z",
};

// SSE_MAX_CONNECTIONS overridden to 2 so the test saturates quickly.
const TEST_SSE_MAX = 2;

before(async () => {
    home = await mkdtemp(join(tmpdir(), "model-router-572-"));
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

    const { startServer } = await import("../../server.mjs");
    entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        sseMaxConnections: TEST_SSE_MAX,
        sseHeartbeatMs: 200,
        sseRetryMs: 500,
    });
});

after(async () => {
    if (entry) await closeServer(entry);
    if (home) await removeTempDir(home);
});

// ---------------------------------------------------------------------------
// Helpers for real HTTP stream management
// ---------------------------------------------------------------------------

function openStream(overrides = {}) {
    return new Promise((resolve, reject) => {
        const { port } = new URL(entry.url);
        const auth = overrides.auth === null ? null : `Bearer ${entry.token}`;
        const headers = auth ? { Authorization: auth } : {};
        const req = http.request(
            { host: "127.0.0.1", port, path: "/events", method: "GET", headers },
            (res) => {
                const stream = { req, res, chunks: [], status: res.statusCode, headers: res.headers };
                res.setEncoding("utf8");
                res.on("data", (c) => stream.chunks.push(c));
                res.on("error", () => {});
                req.on("error", () => {});
                resolve(stream);
            }
        );
        req.on("error", reject);
        req.end();
    });
}

function closeStream(stream) {
    stream.req.destroy();
    stream.res.destroy();
}

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 20 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
    }
    return predicate();
}

// ---------------------------------------------------------------------------
// Part (a): server-side 503 contract under saturation
// ---------------------------------------------------------------------------

test("server returns a clean 503 with no-store when the SSE limit is reached (#572)", async () => {
    const held = [];
    try {
        // Fill the pool to the configured limit.
        for (let i = 0; i < TEST_SSE_MAX; i += 1) {
            const s = await openStream();
            held.push(s);
        }
        assert.ok(
            await waitFor(() => entry.clients.size === TEST_SSE_MAX),
            `${TEST_SSE_MAX} streams are live`
        );

        // The next authenticated request must get a clean 503.
        const overflow = await openStream();
        held.push(overflow);
        assert.equal(overflow.status, 503, "the over-limit request gets 503");
        assert.equal(
            overflow.headers["cache-control"],
            "no-store",
            "the 503 respects the no-store contract"
        );
        assert.doesNotMatch(
            overflow.headers["content-type"] ?? "",
            /text\/event-stream/,
            "the 503 is NOT an event stream (no body to parse)"
        );
        for (const name of ["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]) {
            assert.equal(
                overflow.headers[name],
                undefined,
                `no CORS header (${name}) on the 503`
            );
        }
        // The body is plain text, not an SSE frame.
        await waitFor(() => overflow.chunks.join("").length > 0);
        const body = overflow.chunks.join("");
        assert.match(body, /SSE connection limit reached/, "body explains the limit");
        assert.doesNotMatch(body, /^retry:/m, "no retry: hint on a 503 (#177)");
        assert.doesNotMatch(body, /^event:/m, "no event frame on a 503");

        // The pool size is unchanged: the 503 did not register a client.
        assert.equal(entry.clients.size, TEST_SSE_MAX, "the 503 did not consume a slot");
    } finally {
        for (const s of held.splice(0)) closeStream(s);
    }
});

test("closing a stream frees a slot so the next client gets 200 (#572)", async () => {
    const held = [];
    try {
        // Fill to limit.
        for (let i = 0; i < TEST_SSE_MAX; i += 1) held.push(await openStream());
        assert.ok(await waitFor(() => entry.clients.size === TEST_SSE_MAX));

        // Close one stream to free a slot.
        closeStream(held.shift());
        assert.ok(await waitFor(() => entry.clients.size === TEST_SSE_MAX - 1), "slot freed");

        // A new client should now get 200.
        const fresh = await openStream();
        held.push(fresh);
        assert.equal(fresh.status, 200, "after freeing a slot, the next client connects");
        assert.equal(fresh.headers["content-type"], "text/event-stream", "content-type is event-stream");
        assert.equal(fresh.headers["cache-control"], "no-store", "200 also respects no-store");
    } finally {
        for (const s of held.splice(0)) closeStream(s);
    }
});

// ---------------------------------------------------------------------------
// Part (b): client-side backoff and bounded reconnection (vm-mock harness)
// ---------------------------------------------------------------------------

test("renderer client applies exponential backoff after 503 (#572)", async () => {
    const client = mountSseClient();
    assert.equal(client.state.sources.length, 1, "boot opens the first stream");

    // Expected exponential delays: 1000, 2000, 4000, 8000 (ms).
    const expectedDelays = [1000, 2000, 4000, 8000];

    for (let i = 0; i < expectedDelays.length; i += 1) {
        // Simulate the server rejecting with 503.
        await client.armReconnect();
        const pending = client.pending();
        assert.equal(pending.length, 1, `rejection ${i + 1} schedules one retry`);
        assert.equal(
            pending[0].ms,
            expectedDelays[i],
            `rejection ${i + 1} uses exponential backoff (${expectedDelays[i]}ms)`
        );
        // Drain the timer to trigger the reconnect.
        client.drainReconnect();
        assert.equal(
            client.state.sources.length,
            2 + i,
            `rejection ${i + 1} opened a new source`
        );
    }
});

test("renderer client stops reconnecting after SSE_GIVE_UP_AFTER_FAILURES (#572)", async () => {
    const client = mountSseClient();
    const giveUpAfter = client.sandbox.SSE_GIVE_UP_AFTER_FAILURES;
    assert.equal(giveUpAfter, 5, "the give-up threshold is 5 consecutive failures");

    // First 4 failures: each fatalRejection does armReconnect + drainReconnect,
    // so the client reopens after each backoff.
    for (let i = 0; i < giveUpAfter - 1; i += 1) {
        await client.fatalRejection();
    }
    // The 5th failure: armReconnect only (no drain), because the client sees
    // the 5th consecutive rejection and gives up — no timer is scheduled.
    await client.armReconnect();
    assert.equal(
        client.pending().length,
        0,
        "no further retry is scheduled after giving up"
    );
    // Sources: 1 initial + 4 reconnects = 5 total, no 6th.
    assert.equal(
        client.state.sources.length,
        giveUpAfter,
        `exactly ${giveUpAfter} sources (1 initial + 4 reconnects), no 6th`
    );
    // The stale-token banner appears (one node, no duplicates).
    assert.equal(client.createdNodes.length, 1, "the give-up banner is shown once");
    const banner = client.hostNode.children[0];
    assert.equal(banner.id, "sseStaleBanner");
    assert.equal(banner.getAttribute("role"), "alert");
});

test("a successful open resets the backoff counter (#572)", async () => {
    const client = mountSseClient();

    // Two failures: attempt climbs to 2 (delays 1000 then 2000).
    await client.fatalRejection();
    await client.fatalRejection();

    // Third attempt: verify it would be 4000ms (attempt 3).
        await client.armReconnect();
    assert.equal(client.pending()[0].ms, 4000, "third failure schedules 4s backoff");

    // But this time the server accepts: drain the timer, accept the source.
    client.drainReconnect();
    const opened = client.state.sources[client.state.sources.length - 1];
    opened.accept(200);
    await client.flush();
    // Close the stream to simulate a normal drop.
    opened.end();
    await client.flush();

    // After a successful open, the counter resets: next failure is 1000ms again.
    const nextSrc = client.state.sources[client.state.sources.length - 1];
    nextSrc.refuse(503);
    await client.flush();
    assert.equal(
        client.pending().length > 0 ? client.pending()[0].ms : null,
        1000,
        "backoff resets to 1s after a successful open"
    );
});

test("the SSE client code never uses innerHTML (#572)", () => {
    // The shipped client code must not use innerHTML (security: XSS prevention).
    assert.ok(
        !SSE_CLIENT_CODE.includes("innerHTML"),
        "the SSE client block must not reference innerHTML"
    );
});

test("the 503 body never leaks the instance token (#572)", async () => {
    const held = [];
    try {
        // Fill the pool.
        for (let i = 0; i < TEST_SSE_MAX; i += 1) held.push(await openStream());
        assert.ok(await waitFor(() => entry.clients.size === TEST_SSE_MAX));

        const overflow = await openStream();
        held.push(overflow);
        assert.equal(overflow.status, 503);
        await waitFor(() => overflow.chunks.join("").length > 0);
        const body = overflow.chunks.join("");
        assert.ok(
            !body.includes(entry.token),
            "the 503 body never carries the instance token"
        );
    } finally {
        for (const s of held.splice(0)) closeStream(s);
    }
});

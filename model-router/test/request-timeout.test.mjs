// Issue #278: request/idle timeout on the local server (anti slow-client).
//
// The loopback server previously had zero timeout handling: a stalled client
// could hold a connection — and an in-flight handler awaiting disk I/O — open
// forever. `handle` now arms a per-request socket idle timer (req.setTimeout)
// that answers with a sanitized 408 and destroys the socket, while SSE /events
// stays exempt (it is long-lived by design). Connection-level headers/keep-alive
// timeouts cover the raw phases that run before a handler exists.
//
// Same COPILOT_HOME isolation as server-startup-reconcile.test.mjs: a throwaway
// directory, import after fixing the env, a real loopback server on an ephemeral
// port. The short requestTimeoutMs override keeps the timing deterministic.
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-278-"));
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
const routing = await import("../routing.mjs");

const stubCatalog = {
    providers: [
        {
            id: "custom",
            name: "custom",
            models: [{ id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" }],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

const logged = [];
const servers = [];

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    for (const entry of servers) await closeServer(entry);
    await removeTempDir(home);
});

async function boot(overrides = {}) {
    const entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: (error) => logged.push(error),
        ...overrides,
    });
    servers.push(entry);
    return entry;
}

const portOf = (entry) => Number(new URL(entry.url).port);

/**
 * Open a raw socket, send valid POST headers (token + host) and only part of the
 * declared body, then go silent. With a short requestTimeoutMs the server must
 * answer with a 408 and close. Resolves with the whole raw response text once
 * the socket ends (or after `hardTimeout` if it never does).
 */
function slowBodyClient(entry, { contentLength, stallMs = 10_000 }) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: "127.0.0.1", port: portOf(entry) });
        let buffer = "";
        let settled = false;
        const done = (value) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const guard = setTimeout(() => {
            socket.destroy();
            done({ raw: buffer, closed: false, timedOut: true });
        }, stallMs);
        guard.unref?.();
        socket.on("connect", () => {
            const headers =
                "POST /routers/save HTTP/1.1\r\n" +
                `Host: 127.0.0.1:${portOf(entry)}\r\n` +
                `x-router-token: ${entry.token}\r\n` +
                "Content-Type: application/json\r\n" +
                `Content-Length: ${contentLength}\r\n` +
                "\r\n";
            socket.write(headers + "{\"name\":\""); // partial body, then stall
        });
        socket.on("data", (chunk) => {
            buffer += chunk.toString("latin1");
            // The server should tear down after the 408; capture and finish.
            if (/\r\n\r\n/.test(buffer) || /HTTP\/1\.1 408/.test(buffer)) {
                clearTimeout(guard);
                socket.destroy();
                done({ raw: buffer, closed: true, timedOut: false });
            }
        });
        socket.on("close", () => {
            clearTimeout(guard);
            done({ raw: buffer, closed: true, timedOut: false });
        });
        socket.on("error", (err) => {
            clearTimeout(guard);
            if (!settled) {
                settled = true;
                reject(err);
            }
        });
    });
}

// --------------------------------------------------------------------------
// 1) Slow client: a stalled body is answered with a sanitized 408 and dropped.
// --------------------------------------------------------------------------

test("a stalled request body gets a sanitized 408 and the socket is closed", async () => {
    const entry = await boot({ requestTimeoutMs: 150 });
    logged.length = 0;

    const { raw, closed, timedOut } = await slowBodyClient(entry, { contentLength: 1000 });

    assert.ok(!timedOut, "the server must not hang: it should tear the stalled request down");
    assert.match(raw, /^HTTP\/1\.1 408/, `expected a 408 status, got: ${raw.slice(0, 80)}`);
    assert.match(raw, /cache-control:\s*no-store/i, "the 408 keeps the no-store contract");
    assert.match(raw, /request timed out|agotado/i, "the body is a generic timeout reason");
    assert.ok(closed, "the socket is destroyed after the timeout");
    // #108 contract: no internal detail on the wire.
    assertNoPathLeak(raw, "408 timeout reply", [home]);
    assert.doesNotMatch(raw, /Content-Length: 1000/, "the pending byte count is not echoed");
    // A client-driven disconnect is not an unexpected server failure: it stays
    // out of the extension log.
    assert.deepEqual(logged, [], "the timeout must not be reported as an unexpected error");
});

// --------------------------------------------------------------------------
// 2) Normal flows are unaffected: a healthy request finishes before the timer.
// --------------------------------------------------------------------------

test("a healthy GET still returns 200 with no-store (timer cleared on finish)", async () => {
    const entry = await boot({ requestTimeoutMs: 200 });
    const res = await fetch(new URL("/routing", entry.url));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.ok(body.routing, "the routing payload is served unchanged");
});

// --------------------------------------------------------------------------
// 3) SSE /events is exempt: it outlives the short request timeout by design.
// --------------------------------------------------------------------------

test("SSE /events stays open past the request idle timeout (exempt)", async () => {
    const entry = await boot({ requestTimeoutMs: 120, sseHeartbeatMs: 50 });

    const result = await new Promise((resolve, reject) => {
        const req = http.get({
            host: "127.0.0.1",
            port: portOf(entry),
            path: "/events",
            headers: { Authorization: `Bearer ${entry.token}` },
        });
        let status = 0;
        let sawFrame = false;
        let saw408 = false;
        let closedEarly = false;
        req.on("response", (res) => {
            status = res.statusCode;
            if (status === 408) saw408 = true;
            res.on("data", (chunk) => {
                if (/retry:|connected|ping/.test(chunk.toString("utf8"))) sawFrame = true;
            });
            res.on("close", () => {
                closedEarly = true;
            });
        });
        req.on("error", reject);
        // Wait well past requestTimeoutMs; the stream must still be alive.
        setTimeout(() => {
            req.destroy();
            resolve({ status, sawFrame, saw408, closedEarly });
        }, 500);
    });

    assert.equal(result.status, 200, "the SSE handshake still succeeds");
    assert.ok(result.sawFrame, "the heartbeat/connect frames keep the stream alive");
    assert.ok(!result.saw408, "the long-lived stream is never timed out with a 408");
});

// --------------------------------------------------------------------------
// 4) Issue #291: the request timer is IDLE-ONLY, not a total-time cap.
// --------------------------------------------------------------------------
//
// req.setTimeout re-arms on every inbound byte, so it bounds the longest GAP
// between bytes, not the whole request duration. A "slow-drip" client that
// trickles a valid body in small pieces — each gap comfortably under
// requestTimeoutMs but whose cumulative time far exceeds it — must complete
// normally and never be answered with a 408. This is the accepted design
// trade-off documented in server.mjs: a drip that never goes quiet for
// requestTimeoutMs is indistinguishable from a legitimately slow-but-active
// client (and is the same property that keeps long SSE streams alive).

/**
 * Open a raw socket, send valid POST headers for `body`, then write the body in
 * `pieceCount` small pieces separated by `gapMs` sleeps (each well under the
 * server's requestTimeoutMs). Resolves with the raw response once the headers
 * are complete (or the socket ends), or flags a client-side guard timeout.
 */
function slowDripClient(entry, { body, gapMs, pieceCount }) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: "127.0.0.1", port: portOf(entry) });
        let raw = "";
        let settled = false;
        const done = (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(guard);
            socket.destroy();
            resolve(value);
        };
        // Generous guard: the whole point is that the server never trips, so if
        // no response arrives within this wall-clock budget the test fails loudly.
        const guard = setTimeout(() => done({ raw, timedOut: true }), 5_000);
        guard.unref?.();

        const bytes = Buffer.byteLength(body, "utf8");
        const size = Math.max(1, Math.ceil(bytes / pieceCount));

        socket.on("connect", () => {
            socket.write(
                "POST /routers/save HTTP/1.1\r\n" +
                `Host: 127.0.0.1:${portOf(entry)}\r\n` +
                `x-router-token: ${entry.token}\r\n` +
                "Content-Type: application/json\r\n" +
                `Content-Length: ${bytes}\r\n` +
                "\r\n"
            );
            // Drip the body: first piece now, the rest after each gapMs.
            let offset = 0;
            const drip = () => {
                if (settled) return;
                if (offset >= bytes) return; // body fully sent; wait for response
                socket.write(body.slice(offset, offset + size), () => {
                    offset += size;
                    if (offset < bytes) setTimeout(drip, gapMs);
                });
            };
            drip();
        });
        socket.on("data", (chunk) => {
            raw += chunk.toString("latin1");
            if (/\r\n\r\n/.test(raw) || /HTTP\/1\.1 (200|400|408)/.test(raw)) done({ raw, timedOut: false });
        });
        socket.on("close", () => done({ raw, timedOut: false }));
        socket.on("error", (err) => {
            if (!settled) {
                settled = true;
                clearTimeout(guard);
                reject(err);
            }
        });
    });
}

test("a slow-drip body under the idle threshold completes with 200 and never gets a 408", async () => {
    // Timing-budget policy (issue #415): budgets >= 2x the expected interval,
    // deterministic seeds for temporal fuzz, and caution with margins < 100ms
    // under coverage — see docs/testing-ci.md section 6 before tweaking these
    // constants.
    // Idle budget of 600ms; we drip with 120ms gaps so no single gap goes quiet
    // long enough to trip the timer, yet the whole body lands well past the budget.
    // The budget is deliberately generous (600ms vs 120ms gaps): under coverage
    // instrumentation the event loop slows down and tight margins flaked a 408
    // on loaded CI runners (seen 2026-12 with the #403 coverage gate).
    const requestTimeoutMs = 600;
    const gapMs = 120;
    const pieceCount = 6;
    const entry = await boot({ requestTimeoutMs });
    logged.length = 0;

    const body = JSON.stringify({
        version: 1,
        name: "slow-drip-lane",
        switching: "manual",
        routes: [{ name: "plan", models: ["custom/plan"] }],
    });

    const { raw, timedOut } = await slowDripClient(entry, { body, gapMs, pieceCount });

    assert.ok(!timedOut, "the drip must finish and get a response, not hang");
    assert.doesNotMatch(raw, /HTTP\/1\.1 408/, `idle-only timer must not 408 a slow-drip client, got: ${raw.slice(0, 80)}`);
    assert.match(raw, /^HTTP\/1\.1 200/, `the complete body should be accepted, got: ${raw.slice(0, 80)}`);
    assert.equal(logged.length, 0, "a slow-but-active client is not a server error");

    // Cross-check the design is genuinely idle-only: the cumulative drip time
    // (pieceCount * gapMs) exceeds requestTimeoutMs, so a total-time cap would
    // have killed this request. It did not, which is the documented behavior.
    assert.ok(pieceCount * gapMs > requestTimeoutMs, "test setup: total drip must exceed the idle budget");
});


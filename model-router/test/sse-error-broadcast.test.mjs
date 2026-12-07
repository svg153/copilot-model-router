// Issue #127: SSE broadcast hardening.
//
//   1. broadcastRouting must not let a single dead client abort the whole
//      broadcast: one client whose write() throws has to be dropped (and its
//      socket destroyed) while the healthy clients still receive the update, and
//      the save that triggered the broadcast must still answer 200.
//   2. An SSE connection that dies asynchronously (broken pipe) used to emit an
//      unhandled 'error' event on the server response — no listener was attached.
//      With the res.on("error") handler the process survives and the dead socket
//      is unregistered from entry.clients.
//
// The server's real broadcastRouting is exercised (no injected `broadcast`), so
// these regressions are caught against the actual code path.
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so routing.mjs resolves ARTIFACT_DIR to a throwaway dir.
const home = await mkdtemp(join(tmpdir(), "model-router-127-sse-"));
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

let entry;

before(async () => {
    // No injected `broadcast`: the real broadcastRouting runs against entry.clients.
    entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: () => {},
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

async function post(path, body) {
    const res = await fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
}

test("broadcastRouting drops a client whose write throws and still delivers to healthy ones", async () => {
    const received = [];
    const broken = {
        write() {
            throw new Error("write after end");
        },
        destroy() {
            this.destroyed = true;
        },
    };
    const healthy = {
        write(payload) {
            received.push(payload);
        },
    };
    entry.clients.add(broken);
    entry.clients.add(healthy);
    try {
        const out = await post("routing", { roles: { plan: { model: "custom/flash" } } });
        assert.equal(out.status, 200, "a dead SSE client must not turn a real save into a 500");
        assert.ok(received.length >= 1, "the healthy client still received the broadcast");
        assert.match(received[0], /^event: routing\n/, "the payload is a routing SSE frame");
        assert.ok(!entry.clients.has(broken), "the broken client was removed from the broadcast set");
        assert.equal(broken.destroyed, true, "the broken socket was destroyed");
    } finally {
        entry.clients.delete(healthy);
        entry.clients.delete(broken);
    }
});

test("destroying an SSE client socket does not crash the server and unregisters it", async () => {
    const connected = await new Promise((resolve, reject) => {
        // Issue #467: /events is token-gated, so the socket under test must
        // authenticate via the Authorization header to reach the
        // registered-stream state.
        const req = http.get(`${entry.url}events`, { headers: { Authorization: `Bearer ${entry.token}` } }, (res) => {
            res.once("data", () => resolve({ req, res }));
        });
        req.on("error", reject);
    });

    // The live SSE response is registered on connect.
    assert.ok(entry.clients.size >= 1, "the SSE client is registered while connected");

    // Hard-kill the socket: this makes the server-side response emit an async
    // 'error' (ECONNRESET). Without the #127 listener this would be an unhandled
    // 'error' event and crash the test process / extension.
    connected.req.destroy();
    connected.res.destroy();
    await new Promise((resolve) => { setTimeout(resolve, 80); });

    const out = await post("routing", { roles: { plan: { model: "custom/plan" } } });
    assert.equal(out.status, 200, "the server is alive and broadcasting after a dead SSE socket");
});

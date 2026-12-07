// Issue #107: all dynamic GET/SSE responses of the loopback server must carry
// `Cache-Control: no-store` so routing data never persists in a cache. Plain
// state-read GETs stay token-free (the HTML page embeds the token anyway); the
// POST mutation guard must keep working untouched. Issue #197 added the single
// GET exception: /events demands the token as a ?query param, because every
// open stream holds one of the scarce SSE slots.
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

// Same isolation as extension.test.mjs: COPILOT_HOME before the import so
// routing.mjs resolves ARTIFACT_DIR to a throwaway directory.
const home = await mkdtemp(join(tmpdir(), "model-router-get-hardening-"));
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

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "2026-12-04T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;

for (const path of ["routing", "defaults", "catalog", "data", "routers"]) {
    test(`GET /${path} without a token replies with Cache-Control: no-store`, async () => {
        const res = await fetch(`${base()}${path}`);
        assert.equal(res.status, 200, `GET /${path} should stay usable for the canvas`);
        assert.equal(res.headers.get("cache-control"), "no-store");
    });
}

test("GET /routing ignores an X-Router-Token header if the canvas sends one", async () => {
    const withToken = await fetch(`${base()}routing`, { headers: { "X-Router-Token": entry.token } });
    assert.equal(withToken.status, 200);
    assert.equal(withToken.headers.get("cache-control"), "no-store");
    const wrongToken = await fetch(`${base()}routing`, { headers: { "X-Router-Token": "deadbeef" } });
    assert.equal(wrongToken.status, 200);
});

test("GET / (canvas html with the embedded token) is no-store", async () => {
    const res = await fetch(`${base()}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(res.headers.get("cache-control"), "no-store");
});

test("SSE /events replies with Cache-Control: no-store", async () => {
    const controller = new AbortController();
    // Issue #467: the stream is token-gated via the Authorization header —
    // the fetch-based client can attach it (EventSource could not).
    const res = await fetch(`${base()}events`, {
        signal: controller.signal,
        headers: { Authorization: `Bearer ${entry.token}` },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    controller.abort();
});

test("SSE /events without the token is a no-store 403 (#197)", async () => {
    const res = await fetch(`${base()}events`);
    assert.equal(res.status, 403, "/events now demands the instance token");
    assert.equal(res.headers.get("cache-control"), "no-store");
});

test("error responses (404, 403) are no-store too", async () => {
    const notFound = await fetch(`${base()}definitely-not-a-route`);
    assert.equal(notFound.status, 404);
    assert.equal(notFound.headers.get("cache-control"), "no-store");

    const badHost = await new Promise((resolve, reject) => {
        const { port } = new URL(base());
        const req = request({ host: "127.0.0.1", port, path: "/routing", headers: { Host: "evil.example" } }, (res) => {
            res.resume();
            res.on("end", () => resolve(res));
        });
        req.on("error", reject);
        req.end();
    });
    assert.equal(badHost.statusCode, 403);
    assert.equal(badHost.headers["cache-control"], "no-store");
});

test("POST without a token still returns 403 (mutation guard untouched)", async () => {
    const res = await fetch(`${base()}routing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roles: { plan: { model: "evil/x" } } }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("cache-control"), "no-store");
});

test("/vendor keeps its intentional cache header (documented exception)", async () => {
    const res = await fetch(`${base()}vendor/three.core.min.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=/);
});

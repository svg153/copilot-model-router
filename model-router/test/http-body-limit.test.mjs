// Issue #615: direct coverage for the MAX_BODY_BYTES / readBody rejection
// path in server/http.mjs. Before this suite the size guard had zero tests:
// a regression could silently drop the limit (unbounded buffering = easy
// memory DoS on a loopback server) or break the ClientError→400 mapping.
//
// Three layers, same isolation pattern as the sibling suites:
//   1. readBody unit: oversized stream rejects with ClientError and destroys
//      the request; a body just under the limit parses; empty body → {}.
//   2. createRequestHandler integration (mocked req/res, like
//      server-routes.test.mjs): an oversized POST /routing answers 400
//      "request body too large" and leaves routing.json byte-identical (no
//      partial processing).
//   3. Real ephemeral-port server (like http-pin-rejection.test.mjs): the
//      oversized request is rejected over the wire, a near-limit save still
//      lands, and a follow-up GET proves the server stayed alive.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-615-body-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");

const INITIAL_ROUTING = {
    version: 1,
    roles: { plan: { model: "nanbuilders/qwen3.6", effort: "high" } },
    subagents: { agents: {} },
};
await writeFile(routingFile, `${JSON.stringify(INITIAL_ROUTING, null, 2)}\n`);

// Same catalog seam as http-pin-rejection.test.mjs so a near-limit valid save
// is accepted through the full validation circuit.
const CATALOG = [{
    models: [
        { id: "nanbuilders/qwen3.6" },
        { id: "nanbuilders/qwen3.8-flash" },
    ],
}];

const { setDefaultCatalogLoader } = await import("../routing-core.mjs");
setDefaultCatalogLoader(async () => CATALOG);

const { MAX_BODY_BYTES, readBody } = await import("../server/http.mjs");
const { ClientError } = await import("../routing.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");
const { startServer } = await import("../server.mjs");

after(async () => {
    setDefaultCatalogLoader(null);
    await removeTempDir(home);
});

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

/** Fake IncomingMessage that streams `chunks` then ends; records destroy(). */
function makeReq(chunks) {
    const req = new EventEmitter();
    req.headers = {};
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    setImmediate(() => {
        for (const chunk of chunks) req.emit("data", Buffer.from(chunk));
        req.emit("end");
    });
    return req;
}

/** Build a JSON document padded with trailing whitespace to an exact byte size. */
function paddedJson(doc, totalBytes) {
    const json = JSON.stringify(doc);
    assert.ok(totalBytes >= Buffer.byteLength(json), "pad target must fit the document");
    // JSON.parse tolerates trailing whitespace, so padding keeps it valid.
    return json + " ".repeat(totalBytes - Buffer.byteLength(json));
}

// --------------------------------------------------------------------------
// 1) readBody unit path
// --------------------------------------------------------------------------

test("readBody rejects an oversized stream with ClientError and destroys the request", async () => {
    const half = Math.ceil(MAX_BODY_BYTES / 2) + 1024;
    const req = makeReq(["a".repeat(half), "b".repeat(half)]);
    await assert.rejects(
        () => readBody(req),
        (err) => {
            assert.ok(err instanceof ClientError, "the rejection is a curated ClientError");
            assert.equal(err.message, "request body too large");
            return true;
        }
    );
    assert.equal(req.destroyed, true, "the request socket is destroyed once the limit is blown");
});

test("readBody accepts a body just under MAX_BODY_BYTES", async () => {
    const doc = { roles: { plan: { model: "nanbuilders/qwen3.6" } } };
    const raw = paddedJson(doc, MAX_BODY_BYTES - 8);
    const res = await readBody(makeReq([raw]));
    assert.deepEqual(res, doc);
});

test("readBody resolves an empty body to {}", async () => {
    assert.deepEqual(await readBody(makeReq([])), {});
});

// --------------------------------------------------------------------------
// 2) createRequestHandler integration (mocked req/res, no sockets)
// --------------------------------------------------------------------------

class MockRes extends EventEmitter {
    constructor() {
        super();
        this.statusCode = 0;
        this.headers = {};
        this.chunks = [];
        this.headersSent = false;
    }
    writeHead(status, headers = {}) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        this.headersSent = true;
        return this;
    }
    end(chunk) {
        if (chunk != null) this.chunks.push(String(chunk));
        this.emit("finish");
        return this;
    }
    get json() { try { return JSON.parse(this.chunks.join("")); } catch { return null; } }
}

function mockCtx() {
    return {
        entry: { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 },
        fetchCatalog: async () => ({ providers: [{ id: "nanbuilders", models: CATALOG[0].models }], source: "test", fetchedAt: "2026-12-07T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        reportUnexpected: () => {},
        notifyAfterPersist: async () => ({ applied: true, warning: "", warningCode: "" }),
        withDegraded: (diag) => ({ ...(diag ?? {}), degraded: [] }),
        broadcastRoutersDepth: async () => {},
        requestTimeoutMs: 0,
        sseMaxConnections: 4,
        sseHeartbeatMs: 20_000,
        sseRetryMs: 3_000,
        vendorDir: artifacts,
    };
}

async function invokePost(url, rawBody) {
    const req = makeReq([rawBody]);
    req.method = "POST";
    req.url = url;
    req.headers = { host: "127.0.0.1:9", "x-router-token": "testtoken", "content-type": "application/json" };
    const res = new MockRes();
    await createRequestHandler(mockCtx())(req, res);
    return res;
}

test("POST /routing over the limit answers 400 and leaves routing.json untouched", async () => {
    const before = await readFile(routingFile, "utf8");
    const res = await invokePost("/routing", paddedJson(
        { roles: { execute: { model: "nanbuilders/qwen3.8-flash" } } },
        MAX_BODY_BYTES + 4096
    ));
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.error, "request body too large");
    assert.equal(await readFile(routingFile, "utf8"), before, "an oversized body must not partially process");
});

test("POST /routing just under the limit is accepted and applied", async () => {
    const res = await invokePost("/routing", paddedJson(
        { roles: { execute: { model: "nanbuilders/qwen3.8-flash" } } },
        MAX_BODY_BYTES - 8
    ));
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.applied, true);
    assert.equal(res.json.routing.roles.execute.model, "nanbuilders/qwen3.8-flash");
});

// --------------------------------------------------------------------------
// 3) Real ephemeral-port server over the wire
// --------------------------------------------------------------------------

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({ providers: [{ id: "nanbuilders", models: CATALOG[0].models }], source: "test", fetchedAt: "2026-12-07T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    await closeServer(entry);
});

const postRaw = (path, rawBody) =>
    fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: rawBody,
    });

test("an oversized POST over the wire is rejected without partial processing", async () => {
    const before = await readFile(routingFile, "utf8");
    const { revision } = await (await fetch(`${entry.url}routing`)).json();
    // The server destroys the socket mid-upload, so the client either sees a
    // connection failure or (if the reply wins the race) the 400. Either way
    // the request must not be accepted.
    let status = null;
    let body = null;
    try {
        const res = await postRaw("routing", paddedJson(
            { roles: { execute: { model: "nanbuilders/qwen3.8-flash" } } },
            MAX_BODY_BYTES + 65536
        ));
        status = res.status;
        body = await res.json().catch(() => null);
    } catch {
        // fetch failed: the socket was destroyed before the reply landed.
    }
    assert.notEqual(status, 200, "an oversized body must never be accepted");
    if (status !== null) {
        assert.equal(status, 400);
        assert.equal(body.error, "request body too large");
    }
    assert.equal(await readFile(routingFile, "utf8"), before, "the rejected upload must not touch routing.json");
    const after = await (await fetch(`${entry.url}routing`)).json();
    assert.equal(after.revision, revision, "the revision must not move after a rejected upload");
});

test("the server stays alive: a near-limit save lands right after the rejection", async () => {
    const res = await postRaw("routing", paddedJson(
        { roles: { execute: { model: "nanbuilders/qwen3.8-flash", effort: "low" } } },
        MAX_BODY_BYTES - 8
    ));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.applied, true);
    const onDisk = JSON.parse(await readFile(routingFile, "utf8"));
    assert.equal(onDisk.roles.execute.model, "nanbuilders/qwen3.8-flash");
});

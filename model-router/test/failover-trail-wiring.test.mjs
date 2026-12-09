// Issue #889: server→UI wiring for the failover trail. Pins the three links of
// the chain end to end:
//   1. the store (failover-trail-store.mjs) normalizes what routerDecide
//      records — attempts survive, the `error` field of every attempt is
//      ALWAYS dropped, malformed input becomes all-null (no throw);
//   2. the routerDecide workflow records the trail of the decision it just
//      ran (failover path with real attempts; closed-gate path with nulls);
//   3. the "/" route injects the stored trail into renderHtml as
//      options.failoverTrail — the recorded trail when one exists, null (the
//      canvas renders «n/a») otherwise, without breaking the response.
import assert from "node:assert/strict";
import * as module from "node:module";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

// One throwaway COPILOT_HOME for both sides: routing.mjs (workflow fixture)
// and the request handler (root route) resolve their artifact dirs from it.
const home = await mkdtemp(join(tmpdir(), "model-router-889-wiring-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const ROUTING_FILE = join(artifacts, "routing.json");

if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const { recordFailoverTrail, lastFailoverTrail, resetFailoverTrailStore } = await import("../failover-trail-store.mjs");
const { routerDecide } = await import("../workflow.mjs");
const { createRequestHandler } = await import("../server/routes.mjs");

after(async () => { await removeTempDir(home); });

// --- 1. Store contract ------------------------------------------------------

test("store keeps attempts but drops every attempt's error field (issue #889 sanitization)", () => {
    resetFailoverTrailStore();
    const stored = recordFailoverTrail({
        servedBy: " alt/first ",
        fallbackUsed: true,
        attempts: [
            { model: "pin/primary", outcome: "failed", error: "503 secret provider text" },
            { model: "alt/first", outcome: "ok" },
        ],
    });
    assert.deepEqual(stored, {
        servedBy: "alt/first",
        fallbackUsed: true,
        attempts: [
            { model: "pin/primary", outcome: "failed" },
            { model: "alt/first", outcome: "ok" },
        ],
    });
    assert.deepEqual(lastFailoverTrail(), stored);
    assert.ok(!JSON.stringify(lastFailoverTrail()).includes("secret provider text"),
        "provider error text must never reach the stored trail");
});

test("store normalizes malformed input to all-null fields without throwing", () => {
    resetFailoverTrailStore();
    assert.deepEqual(recordFailoverTrail(undefined), { servedBy: null, fallbackUsed: null, attempts: null });
    assert.deepEqual(lastFailoverTrail(), { servedBy: null, fallbackUsed: null, attempts: null });
    resetFailoverTrailStore();
    assert.equal(lastFailoverTrail(), null, "reset restores the «no decision yet» state");
});

// --- 2. routerDecide records the trail of its decision -----------------------

const ROUTER_DOC = {
    name: "failover-lane",
    switching: "manual",
    routes: [{ name: "execute", models: ["pin/primary"], effort: "low" }],
    fallbackOrder: ["alt/first", "alt/second"],
};

function routingFixture({ activeRouter }) {
    return {
        version: 1,
        roles: {
            orchestrate: { model: "pin/primary", effort: "high" },
            plan: { model: "pin/primary", effort: "max" },
            execute: { model: "pin/primary", effort: "low" },
            verify: { model: "pin/primary", effort: "medium" },
        },
        subagents: { agents: {} },
        ...(activeRouter ? { activeRouter } : {}),
    };
}

async function writeRouting(doc) {
    await writeFile(ROUTING_FILE, JSON.stringify(doc, null, 2), "utf8");
}

async function cleanRouting() {
    await rm(ROUTING_FILE, { force: true });
}

function decideCtx(args, responder) {
    return {
        args,
        runId: "test-run",
        phase: () => {},
        log: () => {},
        agent: async (prompt, options) => responder(options),
    };
}

test("routerDecide with failover records the trail with real attempts (no error text)", async () => {
    resetFailoverTrailStore();
    await writeRouting(routingFixture({ activeRouter: ROUTER_DOC }));
    try {
        const result = await routerDecide.run(decideCtx({ task: "T" }, (options) => {
            if (options.model === "pin/primary") {
                throw Object.assign(new Error("provider answered 503"), { status: 503 });
            }
            return '{"route": "execute", "reason": "cheap task"}';
        }));
        assert.equal(result.ok, true);
        const trail = lastFailoverTrail();
        assert.deepEqual(trail, {
            servedBy: "alt/first",
            fallbackUsed: true,
            attempts: [
                { model: "pin/primary", outcome: "failed" },
                { model: "alt/first", outcome: "ok" },
            ],
        });
        assert.ok(!JSON.stringify(trail).includes("503"), "raw provider text must not leak into the trail");
    } finally {
        await cleanRouting();
    }
});

test("routerDecide with the failover gate closed records a null-field trail without breaking", async () => {
    resetFailoverTrailStore();
    // Same router, but without fallbackOrder: the gate stays closed.
    const plainRouter = { ...ROUTER_DOC };
    delete plainRouter.fallbackOrder;
    await writeRouting(routingFixture({ activeRouter: plainRouter }));
    try {
        const result = await routerDecide.run(decideCtx({ task: "T" }, () => '{"route": "execute", "reason": "x"}'));
        assert.equal(result.ok, true);
        assert.deepEqual(lastFailoverTrail(), { servedBy: null, fallbackUsed: null, attempts: null });
    } finally {
        await cleanRouting();
    }
});

// --- 3. The "/" route injects the stored trail into renderHtml ---------------

const stubCatalog = { providers: [{ id: "custom", models: [{ id: "custom/plan" }] }] };
const stubBenchmarks = { rows: [], meta: {}, source: "none" };

class MockRes extends EventEmitter {
    constructor() {
        super();
        this.statusCode = 0;
        this.headers = {};
        this.chunks = [];
    }
    writeHead(status, headers = {}) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        return this;
    }
    write(chunk) { this.chunks.push(String(chunk)); return true; }
    end(chunk) { if (chunk != null) this.chunks.push(chunk.toString("utf8")); this.emit("finish"); return this; }
    get body() { return this.chunks.join(""); }
}

class MockReq extends EventEmitter {
    constructor({ method = "GET", url = "/" } = {}) {
        super();
        this.method = method;
        this.url = url;
        this.headers = {};
        this.destroyed = false;
    }
    setTimeout() { return this; }
    destroy() { this.destroyed = true; }
}

function handlerCtx(renderOptions) {
    return {
        entry: { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 },
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => stubBenchmarks,
        reportUnexpected: () => {},
        withDegraded: (diag) => ({ ...(diag ?? {}), degraded: [] }),
        requestTimeoutMs: 0,
        sseMaxConnections: 4,
        sseHeartbeatMs: 20_000,
        sseRetryMs: 3_000,
        vendorDir: artifacts,
        renderHtml: async (options) => { renderOptions.push(options); return "<html><body>ok</body></html>"; },
        computeInlineHashes: async () => ({ scriptHashes: ["'sha256-abc'"], styleHashes: ["'sha256-def'"] }),
    };
}

async function getRoot(ctx) {
    const res = new MockRes();
    await createRequestHandler(ctx)(new MockReq({ url: "/" }), res);
    return res;
}

test("GET / passes the recorded failover trail to renderHtml", async () => {
    resetFailoverTrailStore();
    recordFailoverTrail({ servedBy: "alt/first", fallbackUsed: true, attempts: [{ model: "alt/first", outcome: "ok" }] });
    const renderOptions = [];
    const res = await getRoot(handlerCtx(renderOptions));
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(renderOptions.length, 1);
    assert.deepEqual(renderOptions[0].failoverTrail, {
        servedBy: "alt/first",
        fallbackUsed: true,
        attempts: [{ model: "alt/first", outcome: "ok" }],
    });
});

test("GET / serves fine with failoverTrail null when no decision was recorded", async () => {
    resetFailoverTrailStore();
    const renderOptions = [];
    const res = await getRoot(handlerCtx(renderOptions));
    assert.equal(res.statusCode, 200);
    assert.equal(renderOptions[0].failoverTrail, null);
    assert.equal(res.body.includes("ok"), true);
});

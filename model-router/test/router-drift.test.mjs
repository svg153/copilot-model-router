// Issue #878: stale model-id detection in saved routers. The check is opt-in
// (explicit API + GET /routers/drift) and TTL-cached; the routerDecide hot path
// must never invoke it. These tests fail without the drift implementation:
// findRouterDrift/checkRouterDrift do not exist on main.
import assert from "node:assert/strict";
import * as module from "node:module";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-drift-"));
process.env.COPILOT_HOME = home;
await mkdir(join(home, "extensions", "model-router", "artifacts"), { recursive: true });
await mkdir(join(home, "extensions", "model-router", "routers"), { recursive: true });

// Same SDK stub as workflow.test.mjs so workflow.mjs (the hot path under test)
// imports without the extension SDK installed.
if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const facade = await import("../routing.mjs");
const { findRouterDrift } = await import("../routing/drift.mjs");
const { routerDecide } = await import("../workflow.mjs");
const { createRoutersReadRoutes } = await import("../server/routes/routers-read.mjs");
const { ROUTERS_DIR } = facade;

after(async () => {
    await removeTempDir(home);
});

// A live catalog that no longer contains every id a saved router may carry.
const LIVE_CATALOG = [
    { id: "vendor-a", label: "Vendor A", models: [{ id: "vendor-a/fast", tier: "cheap" }, { id: "vendor-a/deep", tier: "smart" }] },
    { id: "vendor-b", label: "Vendor B", models: [{ id: "vendor-b/mid", tier: "medium" }] },
];
const CATALOG_MODELS = LIVE_CATALOG.flatMap((provider) => provider.models);

const STALE_ROUTER = {
    name: "stale-lane",
    routes: [
        { name: "fresh", models: ["vendor-a/fast"], effort: "low" },
        { name: "gone", models: ["vendor-a/removed"], effort: "medium" },
    ],
    fallbackOrder: ["vendor-b/old"],
};

async function writeStaleRouter() {
    await writeFile(join(ROUTERS_DIR, "stale-lane.json"), JSON.stringify(STALE_ROUTER, null, 2), "utf8");
}

function countingCatalogLoader(catalog = LIVE_CATALOG) {
    const state = { calls: 0, catalog };
    facade.setDefaultCatalogLoader(async () => {
        state.calls += 1;
        return state.catalog;
    });
    return state;
}

// ---- pure detection ----------------------------------------------------------

test("findRouterDrift reports stale ids in routes and fallbackOrder, fresh ones stay clean", () => {
    const result = findRouterDrift([STALE_ROUTER], CATALOG_MODELS);
    assert.equal(result.checked, true);
    assert.equal(result.stale.length, 1);
    const report = result.stale[0];
    assert.equal(report.name, "stale-lane");
    const ids = report.staleIds.map((entry) => `${entry.field}:${entry.id}`);
    assert.deepEqual(ids, ["models:vendor-a/removed", "fallbackOrder:vendor-b/old"]);
    assert.equal(report.staleIds[0].route, "gone");
    assert.equal(report.staleIds[0].reason, "unknown");
    assert.equal(report.staleIds[1].route, null);
});

test("findRouterDrift is a strict no-op on an empty catalog (checked: false, nothing reported)", () => {
    const result = findRouterDrift([STALE_ROUTER], []);
    assert.equal(result.checked, false);
    assert.deepEqual(result.stale, []);
});

test("findRouterDrift returns no entries for routers whose ids the catalog confirms", () => {
    const clean = { name: "clean-lane", routes: [{ name: "ok", models: ["vendor-a/fast", "vendor-b/mid"] }], fallbackOrder: ["vendor-a/deep"] };
    const result = findRouterDrift([clean], CATALOG_MODELS);
    assert.equal(result.checked, true);
    assert.deepEqual(result.stale, []);
});

// ---- opt-in TTL-cached checker -------------------------------------------------

test("checkRouterDrift reports saved stale ids and caches within the TTL", async () => {
    await writeStaleRouter();
    const loader = countingCatalogLoader();
    facade.resetRouterDriftCache();
    try {
        const first = await facade.checkRouterDrift();
        assert.equal(first.checked, true);
        assert.equal(first.fromCache, false);
        assert.equal(first.stale.length, 1);
        assert.equal(first.stale[0].name, "stale-lane");
        const callsAfterFirst = loader.calls;
        assert.ok(callsAfterFirst > 0, "the first check must read the catalog");

        const second = await facade.checkRouterDrift();
        assert.equal(second.fromCache, true);
        assert.equal(loader.calls, callsAfterFirst, "a cached check must not touch the catalog loader");

        const forced = await facade.checkRouterDrift({ force: true });
        assert.equal(forced.fromCache, false);
        assert.ok(loader.calls > callsAfterFirst, "force must re-read the catalog");
    } finally {
        facade.setDefaultCatalogLoader(null);
        facade.resetRouterDriftCache();
    }
});

test("checkRouterDrift yields checked:false when the catalog is empty", async () => {
    await writeStaleRouter();
    const loader = countingCatalogLoader([]);
    facade.setDefaultCatalogLoader(loader);
    facade.resetRouterDriftCache();
    try {
        const result = await facade.checkRouterDrift();
        assert.equal(result.checked, false);
        assert.deepEqual(result.stale, []);
    } finally {
        facade.setDefaultCatalogLoader(null);
        facade.resetRouterDriftCache();
    }
});

// ---- the routerDecide hot path never detects drift ------------------------------

test("workflow.mjs (routerDecide hot path) contains no drift detection reference", () => {
    const source = readFileSync(new URL("../workflow.mjs", import.meta.url), "utf8");
    assert.equal(/drift/i.test(source), false, "workflow.mjs must not reference drift detection");
    assert.equal(source.includes("routing/drift.mjs"), false);
});

test("routerDecide keeps deciding with stale ids and does not populate the drift cache", async () => {
    await writeStaleRouter();
    const loader = countingCatalogLoader();
    facade.resetRouterDriftCache();
    try {
        const ctx = {
            args: { task: "T" },
            runId: "test-run",
            phase: () => {},
            log: () => {},
            agent: async () => '{"route": "gone", "reason": "matches"}',
            pipeline: async (units, runUnit) => Promise.all(units.map((unit, index) => runUnit([], unit, index))),
        };
        const result = await routerDecide.run(ctx);
        // Existing contract: a stale pin still routes — decide never hides or rewrites it.
        assert.equal(result.ok, true);
        assert.equal(result.router, "stale-lane");
        assert.equal(result.route, "gone");
        assert.equal(result.model, "vendor-a/removed");
        assert.equal(Object.hasOwn(result, "stale"), false);
        assert.equal(Object.hasOwn(result, "drift"), false);

        // If routerDecide had run detection, the cache would hold a checked:true
        // result computed against the live catalog. Swap the catalog to empty and
        // check without force: only a fresh (never-cached) computation can yield
        // checked:false.
        loader.catalog = [];
        const probe = await facade.checkRouterDrift();
        assert.equal(probe.fromCache, false, "routerDecide must not populate the drift cache");
        assert.equal(probe.checked, false);
    } finally {
        facade.setDefaultCatalogLoader(null);
        facade.resetRouterDriftCache();
    }
});

// ---- dedicated endpoint ---------------------------------------------------------

class MockRes {
    constructor() {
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
    end(chunk) { if (chunk != null) this.chunks.push(chunk.toString("utf8")); return this; }
    get body() { return this.chunks.join(""); }
    get json() { try { return JSON.parse(this.body); } catch { return null; } }
}

async function invokeDriftRoute(search = "") {
    const routes = createRoutersReadRoutes({
        entry: { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 },
        fetchCatalog: async () => LIVE_CATALOG,
        routingHistory: { entries: [] },
        reportUnexpected: () => {},
    });
    const res = new MockRes();
    const handled = await routes({ method: "GET", headers: {} }, res, new URL(`/routers/drift${search}`, "http://127.0.0.1"));
    assert.equal(handled, true, "GET /routers/drift must be handled");
    return res;
}

test("GET /routers/drift answers 200 with no-store and the stale report", async () => {
    await writeStaleRouter();
    const loader = countingCatalogLoader();
    facade.resetRouterDriftCache();
    try {
        const res = await invokeDriftRoute();
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["Cache-Control"], "no-store");
        const payload = res.json;
        assert.equal(payload.checked, true);
        assert.equal(payload.fromCache, false);
        assert.equal(payload.stale[0].name, "stale-lane");
        assert.deepEqual(payload.stale[0].staleIds.map((entry) => entry.id), ["vendor-a/removed", "vendor-b/old"]);

        // A second call within the TTL is served from cache (no extra catalog read).
        const calls = loader.calls;
        const cached = await invokeDriftRoute();
        assert.equal(cached.json.fromCache, true);
        assert.equal(loader.calls, calls);

        // ?force=1 bypasses the cache.
        const forced = await invokeDriftRoute("?force=1");
        assert.equal(forced.json.fromCache, false);
        assert.ok(loader.calls > calls);
    } finally {
        facade.setDefaultCatalogLoader(null);
        facade.resetRouterDriftCache();
    }
});

test("the drift route has a rate-limit budget like the other routers GETs", async () => {
    const { DEFAULT_ROUTE_RATE_LIMITS, resolveRouteRateLimit } = await import("../server/http.mjs");
    assert.equal(DEFAULT_ROUTE_RATE_LIMITS["/routers/drift"], 30);
    assert.equal(resolveRouteRateLimit("/routers/drift"), 30);
});

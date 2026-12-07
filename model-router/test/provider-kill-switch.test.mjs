import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

// Issue #643: per-provider kill-switch (MODEL_ROUTER_DISABLED_PROVIDERS).
// Disabled providers are excluded from the catalog shown to the canvas and
// from pin suggestions; the routing engine itself is untouched.

const { parseDisabledProviders, readDisabledProviders, applyProviderKillSwitch } =
    await import("../routing.mjs");
const { ENV_SCHEMA, readEnv } = await import("../routing/env.mjs");
const { catalogDiagnostics } = await import("../routing-diagnostics.mjs");

function makeCatalog() {
    return {
        providers: [
            { id: "provider-a", label: "Provider A", models: [{ id: "provider-a/m1", label: "M1" }] },
            { id: "provider-b", label: "Provider B", models: [{ id: "provider-b/m1", label: "M1" }] },
        ],
        source: "live",
        fetchedAt: "2026-11-02T00:00:00.000Z",
    };
}

// --- env schema --------------------------------------------------------------

test("MODEL_ROUTER_DISABLED_PROVIDERS is registered in the env schema", () => {
    const entry = ENV_SCHEMA.MODEL_ROUTER_DISABLED_PROVIDERS;
    assert.ok(entry, "the kill-switch variable must have a schema entry");
    assert.equal(entry.default(), "", "empty default means 'nothing disabled'");
    assert.notEqual(entry.critical, true, "the kill-switch is optional, never critical");
});

// --- parsing -----------------------------------------------------------------

test("parseDisabledProviders splits on commas and whitespace, dedupes, trims", () => {
    assert.deepEqual(parseDisabledProviders("a, b"), ["a", "b"]);
    assert.deepEqual(parseDisabledProviders("a  b ,a"), ["a", "b"]);
    assert.deepEqual(parseDisabledProviders(""), []);
    assert.deepEqual(parseDisabledProviders(undefined), []);
    assert.deepEqual(parseDisabledProviders(" , , "), []);
});

test("readDisabledProviders reflects process.env changes immediately", () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        assert.deepEqual(readDisabledProviders(), []);
        process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "prov-1, prov-2";
        assert.deepEqual(readDisabledProviders(), ["prov-1", "prov-2"]);
        // Clean reactivation: removing the variable brings providers back.
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        assert.deepEqual(readDisabledProviders(), []);
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

// --- applyProviderKillSwitch --------------------------------------------------

test("applyProviderKillSwitch returns the same catalog object when nothing is disabled", () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        const catalog = makeCatalog();
        assert.equal(applyProviderKillSwitch(catalog), catalog, "identity when nothing is disabled");
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

test("applyProviderKillSwitch excludes the disabled provider and records it (case-insensitive)", () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "Provider-A";
        const catalog = makeCatalog();
        const filtered = applyProviderKillSwitch(catalog);
        assert.notEqual(filtered, catalog, "a filtered catalog must be a copy, not a mutation");
        assert.deepEqual(filtered.providers.map((p) => p.id), ["provider-b"]);
        assert.deepEqual(filtered.disabledProviders, ["Provider-A"]);
        // Other catalog fields survive the shallow copy.
        assert.equal(filtered.source, "live");
        assert.equal(filtered.fetchedAt, catalog.fetchedAt);
        // The original catalog is untouched (the TTL cache relies on this).
        assert.equal(catalog.providers.length, 2);
        assert.equal(catalog.disabledProviders, undefined);
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

test("applyProviderKillSwitch tolerates catalogs without providers", () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "anything";
        const filtered = applyProviderKillSwitch({ source: "fallback" });
        assert.deepEqual(filtered.providers, []);
        assert.deepEqual(filtered.disabledProviders, ["anything"]);
        // A null catalog still degrades gracefully to an empty provider list.
        assert.deepEqual(applyProviderKillSwitch(null).providers, []);
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

test("applyProviderKillSwitch passes null through when nothing is disabled", () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        assert.equal(applyProviderKillSwitch(null), null);
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

// --- diagnostics passthrough ---------------------------------------------------

test("catalogDiagnostics exposes the disabled provider ids", () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "provider-a";
        const catalog = applyProviderKillSwitch(makeCatalog());
        const diag = catalogDiagnostics({}, catalog);
        assert.deepEqual(diag.disabledProviders, catalog.disabledProviders);
        // Diagnostics without a kill-switch report an empty list.
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        assert.deepEqual(catalogDiagnostics({}, makeCatalog()).disabledProviders, []);
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

// --- server-level behavior ------------------------------------------------------

// Isolate routing the same way extension.test.mjs does; must be set before
// importing server.mjs (routing.mjs resolves ARTIFACT_DIR at import).
const home = await mkdtemp(join(tmpdir(), "model-router-killswitch-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        providerId: "provider-a",
        providerLabel: "Provider A",
        roles: {
            orchestrate: { model: "provider-a/m1", effort: "high" },
            plan: { model: "provider-b/m1", effort: "high" },
            execute: { model: "provider-a/m1", effort: "low" },
            verify: { model: "provider-b/m1", effort: "medium" },
        },
        subagents: { agents: {} },
    })
);

const { startServer } = await import("../server.mjs");

// The injected stub mirrors what extension.mjs hands routes: a full catalog
// object. The route applies the kill-switch per request (idempotent in prod).
const killSwitchServerCatalog = makeCatalog();
let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => killSwitchServerCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;

test("GET /catalog excludes the disabled provider and surfaces it in diagnostics", async () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "provider-a";
        const res = await fetch(`${base()}catalog`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "no-store");
        const body = await res.json();
        assert.deepEqual(body.catalog.providers.map((p) => p.id), ["provider-b"], "disabled provider is not shown");
        assert.deepEqual(body.diagnostics.disabledProviders, ["provider-a"]);
        assert.equal(body.diagnostics.providers.length, 1);
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

test("clearing the env var reactivates the provider on the next request (no restart)", async () => {
    const saved = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    try {
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        const res = await fetch(`${base()}catalog?refresh=1`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.deepEqual(body.catalog.providers.map((p) => p.id), ["provider-a", "provider-b"], "provider is back");
        assert.deepEqual(body.diagnostics.disabledProviders, []);
    } finally {
        if (saved === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = saved;
    }
});

test("readEnv still passes unknown names through after the schema addition", () => {
    assert.equal(readEnv("MODEL_ROUTER_TOTALLY_UNKNOWN_XYZ"), "");
});

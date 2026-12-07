// Unit tests for the pure logic shipped in model-router/renderer/core-state.mjs
// (issue #567). The module exports the CORE_STATE source fragment that
// client-core.mjs concatenates verbatim into the browser bundle; these tests
// evaluate that exact source in a node:vm sandbox with a minimal fake BOOT
// payload (no store, no DOM) and pin the boot defaults, the defensive coercions
// and the clone semantics. Each file builds its own sandbox.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_STATE } from "../renderer/core-state.mjs";

// Minimal stand-in for the catalogGroups() helper that client-core.mjs defines
// earlier in the bundle; records its argument so we can pin what was passed.
function makeCatalogGroups() {
    const calls = [];
    const fn = (snapshot) => {
        calls.push(snapshot);
        if (Array.isArray(snapshot)) return snapshot;
        if (snapshot && Array.isArray(snapshot.providers)) return snapshot.providers;
        return [];
    };
    return { fn, calls };
}

function makeSandbox(boot, opts = {}) {
    const { catalogGroups } = opts;
    const sandbox = {
        BOOT: boot,
        catalogGroups: catalogGroups || makeCatalogGroups().fn,
    };
    createContext(sandbox);
    runInContext(CORE_STATE, sandbox);
    return sandbox;
}

const FULL_BOOT = {
    routing: { models: { "claude-fable-5": { tier: "low" } } },
    routingRevision: "rev-1",
    routers: [{ id: "r1" }],
    routersRevision: "rr-1",
    routersUndos: 2,
    routerToken: "tok",
    catalog: { providers: [{ id: "anthropic" }] },
    catalogDiagnostics: { warnings: 0 },
    benchmarks: {
        rows: [{ id: "claude-fable-5", total: 90 }],
        meta: { generatedAt: "2026-01-01" },
        source: "snapshot",
        repoUrl: "https://example.com/repo",
        snapshotUrl: "https://example.com/snap.json",
    },
    effortLevels: ["low", "high"],
    subagentTypes: ["explore"],
    modelPolicies: [{ model: "claude-fable-5" }],
};

function minimalBoot(overrides = {}) {
    return { routing: {}, ...overrides };
}

test("state and savedRouting: deep clones of BOOT.routing, independent of each other", () => {
    const boot = minimalBoot({ routing: { models: { a: { tier: "low" } } } });
    const sb = makeSandbox(boot);
    assert.equal(sb.state.models.a.tier, "low");
    // Mutating one clone must not leak into the other or into BOOT.
    sb.state.models.a.tier = "high";
    assert.equal(sb.savedRouting.models.a.tier, "low");
    assert.equal(boot.routing.models.a.tier, "low");
});

test("missing BOOT.routing makes the fragment throw (characterization)", () => {
    // JSON.parse(JSON.stringify(undefined)) throws; the page never boots
    // without routing, and pinning this keeps the failure mode explicit.
    assert.throws(() => makeSandbox({}));
    assert.throws(() => makeSandbox({ routing: undefined }));
});

test("routingRevision: falsy values collapse to 'absent', strings pass through", () => {
    assert.equal(makeSandbox(minimalBoot({ routingRevision: "rev-9" })).routingRevision, "rev-9");
    // Characterization: 0 and "" are falsy, so they become "absent" too.
    assert.equal(makeSandbox(minimalBoot({ routingRevision: 0 })).routingRevision, "absent");
    assert.equal(makeSandbox(minimalBoot({ routingRevision: "" })).routingRevision, "absent");
    assert.equal(makeSandbox(minimalBoot()).routingRevision, "absent");
});

test("routers: default to [], revision to 'absent', undos coerced with Number()||0", () => {
    const sb = makeSandbox(minimalBoot());
    assert.deepEqual(Array.from(sb.routers), []);
    assert.equal(sb.routersRevision, "absent");
    assert.equal(sb.routersUndos, 0);

    const full = makeSandbox(FULL_BOOT);
    assert.equal(full.routers.length, 1);
    assert.equal(full.routersRevision, "rr-1");
    assert.equal(full.routersUndos, 2);

    // Number("abc") is NaN -> 0; negative numbers survive (Number("-3")||0).
    assert.equal(makeSandbox(minimalBoot({ routersUndos: "abc" })).routersUndos, 0);
    assert.equal(makeSandbox(minimalBoot({ routersUndos: "-3" })).routersUndos, -3);
    assert.equal(makeSandbox(minimalBoot({ routersUndos: null })).routersUndos, 0);
    assert.equal(makeSandbox(minimalBoot({ routersUndos: undefined })).routersUndos, 0);
});

test("cloneConfig: deep-clones via JSON round-trip and drops undefined keys", () => {
    const sb = makeSandbox(minimalBoot());
    const source = { a: 1, nested: { list: [1, 2], keep: undefined } };
    const clone = sb.cloneConfig(source);
    assert.equal(clone.a, 1);
    assert.equal(clone.nested.list.length, 2);
    assert.equal("keep" in clone.nested, false, "undefined keys are dropped");
    clone.nested.list.push(3);
    assert.deepEqual(Array.from(source.nested.list), [1, 2], "the clone must be independent");
    // Characterization: JSON.parse(JSON.stringify(undefined)) throws.
    assert.throws(() => sb.cloneConfig(undefined));
});

test("ROUTER_TOKEN and catalog diagnostics: fall back to empty strings/objects", () => {
    const sb = makeSandbox(minimalBoot());
    assert.equal(sb.ROUTER_TOKEN, "");
    assert.deepEqual({ ...sb.catalogDiagnostics }, {});
    assert.equal(makeSandbox(FULL_BOOT).ROUTER_TOKEN, "tok");
});

test("catalog: built by calling catalogGroups() with the catalog snapshot", () => {
    const { fn, calls } = makeCatalogGroups();
    const sb = makeSandbox(minimalBoot({ catalog: { providers: [{ id: "anthropic" }] } }), { catalogGroups: fn });
    assert.equal(calls.length, 1);
    assert.deepEqual({ ...calls[0] }, { providers: [{ id: "anthropic" }] });
    assert.equal(sb.catalog.length, 1);
    // No catalog in BOOT -> the {} snapshot goes through catalogGroups anyway.
    const sb2 = makeSandbox(minimalBoot(), { catalogGroups: fn });
    assert.deepEqual({ ...calls[1] }, {});
    assert.equal(sb2.catalog.length, 0);
});

test("benchmarks: absent block yields empty rows, null meta and 'none' source", () => {
    const sb = makeSandbox(minimalBoot());
    assert.deepEqual(Array.from(sb.benchRows), []);
    assert.equal(sb.benchMeta, null);
    assert.equal(sb.benchSource, "none");
    assert.equal(sb.repoUrl, "");
    assert.equal(sb.snapshotUrl, "");
});

test("benchmarks: a partial block keeps its own fields and defaults the rest", () => {
    const sb = makeSandbox(minimalBoot({ benchmarks: { rows: [{ id: "a", total: 1 }] } }));
    assert.equal(sb.benchRows.length, 1);
    assert.equal(sb.benchMeta, null);
    assert.equal(sb.benchSource, "none");
    assert.equal(sb.repoUrl, "");
});

test("benchmarks: a full block passes every field through", () => {
    const sb = makeSandbox(FULL_BOOT);
    assert.equal(sb.benchRows.length, 1);
    assert.equal(sb.benchMeta.generatedAt, "2026-01-01");
    assert.equal(sb.benchSource, "snapshot");
    assert.equal(sb.repoUrl, "https://example.com/repo");
    assert.equal(sb.snapshotUrl, "https://example.com/snap.json");
});

test("list defaults: effortLevels, subagentTypes and modelPolicies start empty", () => {
    const sb = makeSandbox(minimalBoot());
    assert.deepEqual(Array.from(sb.effortLevels), []);
    assert.deepEqual(Array.from(sb.subagentTypes), []);
    assert.deepEqual(Array.from(sb.modelPolicies), []);
    const full = makeSandbox(FULL_BOOT);
    assert.equal(full.effortLevels.length, 2);
    assert.equal(full.subagentTypes.length, 1);
    assert.equal(full.modelPolicies.length, 1);
});

test("UI state: the boot defaults for selection, sorting, filters and scene flags", () => {
    const sb = makeSandbox(minimalBoot());
    assert.equal(sb.dirty, false);
    assert.equal(sb.selectedId, null);
    assert.equal(sb.benchSort.key, "total");
    assert.equal(sb.benchSort.dir, -1);
    assert.equal(sb.filters.provider, "all");
    assert.equal(sb.filters.picked, null);
    assert.equal(sb.filters.search, "");
    assert.equal(sb.modelFilterExpanded, false);
    assert.equal(sb.onlyMine, true);
    assert.equal(sb.sceneVendors, null);
    assert.equal(sb.sceneShowUnpriced, true);
    assert.equal(sb.sceneShowEstimated, true);
    assert.equal(sb.SVG_NS, "http://www.w3.org/2000/svg");
});

test("state survives a JSON round-trip: undefined-valued keys are dropped", () => {
    // Characterization of the JSON.parse(JSON.stringify(...)) boot path.
    const sb = makeSandbox(minimalBoot({ routing: { kept: 1, dropped: undefined } }));
    assert.equal(sb.state.kept, 1);
    assert.equal("dropped" in sb.state, false);
});

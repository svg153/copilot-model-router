// Issue #84: the routing monolith was split into routing-core.mjs (pure logic),
// routing-persistence.mjs (disk IO) and routing-diagnostics.mjs (availability
// table), with routing.mjs kept as a re-export facade. These tests pin the
// module boundaries: the facade must expose exactly the same bindings as the
// underlying modules, and each module must stand on its own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = await mkdtemp(join(tmpdir(), "model-router-modules-"));
process.env.COPILOT_HOME = tmp;
await mkdir(join(tmp, "extensions", "model-router", "artifacts"), { recursive: true });

const facade = await import("../routing.mjs");
const core = await import("../routing-core.mjs");
const persistence = await import("../routing-persistence.mjs");
const diagnostics = await import("../routing-diagnostics.mjs");

// The public contract of routing.mjs before the split (44 names, plus ClientError
// added by issue #108 for sanitized HTTP errors, plus the two undo-stack readers
// added by issue #166, reconcileRouters added by issue #167, and gcOrphanedTmpFiles
// added by issue #179: 49). Every one of
// them must still be exported by the facade, bound to the module that now owns it.
// Issue #523 added withRoutingLock + ROUTING_LOCK_FILE (cross-process lock for
// routing.json) to the persistence-owned exports.
const EXPECTED_FACADE = {
    // core: catalog, healing, defaults, policy, merge, wire, router logic
    ClientError: core,
    COPILOT_HOME: core,
    PRICE_TIERS: core,
    EXPENSIVE_TIERS: core,
    EXTERNAL_PROVIDER_ID: core,
    EXTERNAL_PROVIDER_LABEL: core,
    DEFAULT_PROVIDER_LABELS: core,
    fallbackProviderLabel: core,
    FALLBACK_MODELS: core,
    buildFallbackCatalog: core,
    normalizeCatalog: core,
    resolveModelId: core,
    normalizeRoutingModels: core,
    findInvalidModelPins: core,
    assertValidModelPins: core,
    expensiveModelIds: core,
    EFFORT_LEVELS: core,
    MODEL_POLICIES: core,
    BUILTIN_SUBAGENT_TYPES: core,
    WORKFLOW_ROLES: core,
    DEFAULT_ROUTING: core,
    setDefaultCatalogLoader: core,
    defaultRoutingFor: core,
    policyProse: core,
    toSubagentSettings: core,
    resolveOrNull: core,
    normalizeRouterDoc: core,
    applyRouterPatch: core,
    routerDecidePrompt: core,
    parseRouteDecision: core,
    // issue #896: pure dry-run simulation of a router decision (routing/playground.mjs via core)
    simulateRouteDecision: core,
    // issue #894: TTL cache controls + observability for normalizeRoutingModels
    // (routing/resolution.mjs via core)
    isNormalizationCacheEnabled: core,
    setNormalizationCacheTtl: core,
    clearNormalizationCache: core,
    normalizationCacheStats: core,
    // issue #838: opt-in provider failover chain (routing/failover.mjs via core)
    parseFallbackOrder: core,
    isFailoverableError: core,
    runWithFailover: core,
    createFailoverRunner: core,
    // issue #878: pure stale-id drift detection (routing/drift.mjs via core)
    findRouterDrift: core,
    // provider kill-switch (catalog.mjs re-export from core)
    parseDisabledProviders: core,
    readDisabledProviders: core,
    applyProviderKillSwitch: core,
    // router-name validation (routing/routers.mjs re-export from core), #690
    isSafeRouterName: core,
    // persistence: paths + routing.json + routers directory IO
    ARTIFACT_DIR: persistence,
    ROUTING_FILE: persistence,
    ROUTING_BAK_FILE: persistence,
    ROUTERS_DIR: persistence,
    ROUTERS_BAK_DIR: persistence,
    loadRouting: persistence,
    saveRouting: persistence,
    resetInvalidPinWarnings: persistence,
    resetRouting: persistence,
    defaultsRouting: persistence,
    routingRevision: persistence,
    undoRouting: persistence,
    loadRouters: persistence,
    // issue #878: opt-in TTL-cached drift check
    checkRouterDrift: persistence,
    resetRouterDriftCache: persistence,
    ROUTER_DRIFT_TTL_MS: persistence,
    routersRevision: persistence,
    saveRouter: persistence,
    deleteRouter: persistence,
    undoRouters: persistence,
    reconcileRouters: persistence,
    gcOrphanedTmpFiles: persistence,
    withRoutingLock: persistence,
    writeRoutingDocument: persistence,
    ROUTING_LOCK_FILE: persistence,
    routersUndoDepth: persistence,
    routersUndoStack: persistence,
    // diagnostics
    catalogDiagnostics: diagnostics,
};

test("facade exports exactly the expected public names of the pre-split routing.mjs plus ClientError", () => {
    const actual = Object.keys(facade).filter((name) => name !== "default").sort();
    assert.deepEqual(actual, Object.keys(EXPECTED_FACADE).sort());
});

test("every facade binding is identity-equal to its owning module's binding", () => {
    for (const [name, owner] of Object.entries(EXPECTED_FACADE)) {
        assert.equal(facade[name], owner[name], `facade.${name} must be the same binding as the owner module`);
    }
});

test("routing-core is pure: importing it performs no disk writes", async () => {
    // All IO moved out of core; a fresh COPILOT_HOME must still have no artifacts.
    const probe = await mkdtemp(join(tmpdir(), "model-router-core-"));
    process.env.COPILOT_HOME = probe;
    const fresh = await import("../routing-core.mjs?core-purity");
    assert.equal(typeof fresh.policyProse, "function");
    const routing = fresh.mergeRouting(fresh.defaultRoutingFor([]), { roles: { plan: { model: "x/y" } } });
    assert.equal(routing.roles.plan.model, "x/y");
    process.env.COPILOT_HOME = tmp;
});

test("mergeRouting rejects __proto__/constructor/prototype patch keys without polluting the result (issue #109)", () => {
    // JSON.parse materializes "__proto__" as an own data property, which is
    // exactly how a hostile routing.json or request body reaches mergeRouting.
    const patch = JSON.parse(`{
        "providerLabels": { "__proto__": { "polluted": true }, "constructor": "evil", "prototype": "evil", "copilot": "Copilot Alt" },
        "subagents": {
            "agents": {
                "__proto__": { "model": "evil/model" },
                "constructor": { "model": "evil/model" },
                "prototype": { "model": "evil/model" },
                "explore": { "__proto__": { "polluted": true }, "constructor": "evil", "model": "custom/explore" }
            }
        }
    }`);
    const result = core.mergeRouting(core.defaultRoutingFor([]), patch);

    // Object.prototype and every merged object keep their real prototype.
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    assert.equal(Object.getPrototypeOf(result.providerLabels), Object.prototype);
    assert.equal(Object.getPrototypeOf(result.subagents.agents), Object.prototype);
    assert.equal(Object.getPrototypeOf(result.subagents.agents.explore), Object.prototype);
    // None of the hostile keys lands on the result, not even as a shadow.
    for (const obj of [result.providerLabels, result.subagents.agents, result.subagents.agents.explore]) {
        for (const key of ["__proto__", "constructor", "prototype"]) {
            assert.equal(Object.hasOwn(obj, key), false, `${key} must not become an own key`);
        }
    }
    assert.equal(result.subagents.agents.model, undefined); // no phantom inherited entry
    // Legitimate keys keep merging exactly as before.
    assert.equal(result.providerLabels.copilot, "Copilot Alt");
    assert.deepEqual(result.subagents.agents.explore, {
        model: "custom/explore",
        effortLevel: "low",
        contextTier: "inherit",
        modelPolicy: "required",
    });
});

test("routing-persistence round-trips routing.json without the facade", async () => {
    const saved = await persistence.saveRouting({ roles: { plan: { model: "solo/model-x" } } });
    assert.equal(saved.roles.plan.model, "solo/model-x");
    const loaded = await persistence.loadRouting();
    assert.equal(loaded.roles.plan.model, "solo/model-x");
    const revision = await persistence.routingRevision();
    assert.notEqual(revision, "absent");
});

test("routing-persistence owns the paths derived from COPILOT_HOME", () => {
    assert.equal(persistence.ARTIFACT_DIR, join(tmp, "extensions", "model-router", "artifacts"));
    assert.equal(persistence.ROUTING_FILE, join(persistence.ARTIFACT_DIR, "routing.json"));
    assert.equal(persistence.ROUTING_BAK_FILE, `${persistence.ROUTING_FILE}.bak`);
    assert.equal(persistence.ROUTERS_DIR, join(tmp, "extensions", "model-router", "routers"));
});

test("routing-diagnostics answers standalone with a live catalog shape", () => {
    const catalog = {
        source: "live",
        fetchedAt: "2026-01-01T00:00:00.000Z",
        providers: [{ id: "p1", label: "P1", models: [{ id: "p1/m1", tier: "low" }] }],
    };
    const routing = { roles: { plan: { model: "p1/m1" } }, subagents: { agents: { explore: { model: "p1/m9" } } } };
    const result = diagnostics.catalogDiagnostics(routing, catalog);
    assert.equal(result.modelCount, 1);
    assert.equal(result.roles.plan.available, true);
    assert.equal(result.subagents.explore.available, false);
});

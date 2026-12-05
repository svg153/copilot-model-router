// Integration tests for routing-core.mjs (issue #326).
//
// routing-core holds the pure routing logic (parse, validate, merge, heal) that
// had no dedicated test file; persistence integration (loadRouting/saveRouting)
// runs through routing-persistence.mjs against a throwaway COPILOT_HOME so the
// whole load → validate → merge → persist chain is exercised together.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-core-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const core = await import("../routing-core.mjs");
const persistence = await import("../routing-persistence.mjs");

const {
    BUILTIN_SUBAGENT_TYPES,
    ClientError,
    DEFAULT_ROUTING,
    EFFORT_LEVELS,
    WORKFLOW_ROLES,
    applyRouterPatch,
    buildFallbackCatalog,
    defaultRoutingFor,
    expensiveModelIds,
    fallbackProviderLabel,
    isSafeRouterName,
    mergeRouting,
    modelsFromCatalog,
    normalizeCatalog,
    normalizeRouterDoc,
    normalizeRoutingModels,
    parseRouting,
    parseRouteDecision,
    policyProse,
    resolveModelId,
    resolveOrNull,
    routerDecidePrompt,
    setDefaultCatalogLoader,
    toSubagentSettings,
} = core;

const {
    ROUTING_BAK_FILE,
    ROUTING_FILE,
    loadRouting,
    resetRouting,
    routingRevision,
    saveRouting,
} = persistence;

const PROVIDER = "c086edfb-7e83-4b80-a34e-3fd2b0c988bf";
const FLASH = `${PROVIDER}/deepseek-v4-flash`;
const QWEN = `${PROVIDER}/qwen3.8-flash`;
const GLM = `${PROVIDER}/glm5.3-flash`;
const MIMO = `${PROVIDER}/mimo-v2.6-flash`;
const SONNET = "claude-sonnet-5.5";

/** Catalog with unique basenames so bare ids heal predictably. */
const catalogWith = (...models) => [
    { id: PROVIDER, label: "BYOK", ordering: 1, models: models.map((m) => (typeof m === "string" ? { id: m } : m)) },
];
const fullCatalog = () => catalogWith(FLASH, QWEN, GLM, MIMO, { id: SONNET });

const routingWithAgents = (agents) => ({
    ...DEFAULT_ROUTING,
    subagents: { ...DEFAULT_ROUTING.subagents, agents },
});

// ============================== parseRouting ==============================

test("parseRouting reads a valid JSON document", () => {
    assert.deepEqual(parseRouting('{"version":1,"a":[1,2]}'), { version: 1, a: [1, 2] });
});

test("parseRouting strips a leading UTF-8 BOM (PowerShell Set-Content)", () => {
    assert.deepEqual(parseRouting('\uFEFF{"version":1}'), { version: 1 });
});

test("parseRouting throws on corrupt JSON", () => {
    assert.throws(() => parseRouting("{not json"), SyntaxError);
});

test("parseRouting throws on an empty file", () => {
    assert.throws(() => parseRouting(""), SyntaxError);
});

// ============================== loadRouting ==============================

test("loadRouting returns merged defaults when the file is missing", async () => {
    setDefaultCatalogLoader(null);
    const routing = await loadRouting();
    assert.equal(routing.version, 1);
    for (const role of WORKFLOW_ROLES) assert.ok(routing.roles[role]?.model, `missing role ${role}`);
    for (const type of BUILTIN_SUBAGENT_TYPES) assert.ok(routing.subagents.agents[type]?.model);
});

test("loadRouting merges the persisted file over the defaults wholesale per agent", async () => {
    await writeFile(ROUTING_FILE, JSON.stringify({
        version: 1,
        subagents: { agents: { explore: { model: QWEN, effortLevel: "high" } } },
    }), "utf8");
    setDefaultCatalogLoader(null);
    const routing = await loadRouting();
    // replaceAgentEntries: fields the file does not mention are not refilled from defaults.
    assert.equal(routing.subagents.agents.explore.model, QWEN);
    assert.equal(routing.subagents.agents.explore.effortLevel, "high");
    assert.equal(routing.subagents.agents.explore.modelPolicy, undefined);
    // Untouched agents keep their defaults.
    assert.equal(
        routing.subagents.agents["general-purpose"].model,
        DEFAULT_ROUTING.subagents.agents["general-purpose"].model,
    );
});

test("loadRouting falls back to the .bak copy when routing.json is corrupt", async () => {
    await writeFile(ROUTING_BAK_FILE, JSON.stringify({
        version: 1,
        roles: { execute: { model: QWEN } },
    }), "utf8");
    await writeFile(ROUTING_FILE, "{ this is not json", "utf8");
    setDefaultCatalogLoader(null);
    const routing = await loadRouting();
    assert.equal(routing.roles.execute.model, QWEN);
});

test("loadRouting on a corrupt file without a backup regenerates defaults", async () => {
    await writeFile(ROUTING_FILE, "###", "utf8");
    await rm(ROUTING_BAK_FILE, { force: true });
    setDefaultCatalogLoader(null);
    const routing = await loadRouting();
    assert.deepEqual(Object.keys(routing.roles).sort(), [...WORKFLOW_ROLES].sort());
});

test("loadRouting heals bare ids in memory but leaves the file untouched on disk", async () => {
    await writeFile(ROUTING_FILE, JSON.stringify({
        version: 1,
        roles: { execute: { model: "deepseek-v4-flash" } },
    }), "utf8");
    setDefaultCatalogLoader(async () => fullCatalog());
    const routing = await loadRouting();
    assert.equal(routing.roles.execute.model, FLASH, "bare id must heal against the live catalog");
    const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(onDisk.roles.execute.model, "deepseek-v4-flash", "the read path never rewrites disk");
    setDefaultCatalogLoader(null);
});

// ============================== validateRouting / normalizeRouterDoc ==============================

const validRouterDoc = () => ({
    version: 1,
    name: "my-router",
    switching: "manual",
    routes: [{ name: "cheap", models: [QWEN], when: "bulk work", enforcement: "preferred" }],
});

test("normalizeRouterDoc accepts a valid router and normalizes it", () => {
    const out = normalizeRouterDoc(validRouterDoc(), []);
    assert.equal(out.name, "my-router");
    assert.equal(out.version, 1);
    assert.equal(out.switching, "manual");
    assert.equal(out.routes[0].enforcement, "preferred");
});

test("normalizeRouterDoc applies defaults for optional fields", () => {
    const out = normalizeRouterDoc({ name: "r1", routes: [{ name: "a", models: ["x/y"] }] }, []);
    assert.equal(out.switching, "manual");
    assert.equal(out.routes[0].enforcement, "preferred");
    assert.equal(out.routes[0].effort, undefined);
});

test("normalizeRouterDoc rejects a non-object document", () => {
    for (const bad of [null, undefined, "text", 42, []]) {
        assert.throws(() => normalizeRouterDoc(bad, []), ClientError, `should reject ${JSON.stringify(bad)}`);
    }
});

test("normalizeRouterDoc rejects a wrong version", () => {
    assert.throws(() => normalizeRouterDoc({ ...validRouterDoc(), version: 2 }, []), /version: 1/);
});

test("normalizeRouterDoc rejects invalid router names", () => {
    for (const name of ["", "UPPER", "-lead", "has space", "x".repeat(65)]) {
        assert.throws(
            () => normalizeRouterDoc({ ...validRouterDoc(), name }, []),
            /Nombre de router inválido/,
            `should reject name ${JSON.stringify(name)}`,
        );
    }
});

test("normalizeRouterDoc rejects Windows reserved names (issue #162)", () => {
    for (const name of ["con", "prn", "aux", "nul", "com1", "lpt9"]) {
        assert.throws(() => normalizeRouterDoc({ ...validRouterDoc(), name }, []), /Nombre de router inválido/);
    }
});

test("normalizeRouterDoc rejects missing or empty routes", () => {
    assert.throws(() => normalizeRouterDoc({ name: "r", routes: [] }, []), /al menos una ruta/);
    assert.throws(() => normalizeRouterDoc({ name: "r" }, []), /al menos una ruta/);
});

test("normalizeRouterDoc rejects a route without models or with empty ids", () => {
    assert.throws(() => normalizeRouterDoc({ name: "r", routes: [{ name: "a" }] }, []), /al menos un modelo/);
    assert.throws(() => normalizeRouterDoc({ name: "r", routes: [{ name: "a", models: ["  "] }] }, []), /vacío o no textual/);
    assert.throws(() => normalizeRouterDoc({ name: "r", routes: [{ name: "a", models: [null] }] }, []), /vacío o no textual/);
});

test("normalizeRouterDoc rejects duplicate route names", () => {
    assert.throws(
        () => normalizeRouterDoc({
            name: "r",
            routes: [{ name: "dup", models: ["x/y"] }, { name: "dup", models: ["a/b"] }],
        }, []),
        /duplicado/,
    );
});

test("normalizeRouterDoc validates switching, effort and enforcement", () => {
    assert.throws(() => normalizeRouterDoc({ ...validRouterDoc(), switching: "yes" }, []), /switching/);
    assert.throws(
        () => normalizeRouterDoc({ ...validRouterDoc(), routes: [{ name: "a", models: [QWEN], effort: "ultra" }] }, [QWEN]),
        /effort inválido/,
    );
    assert.throws(
        () => normalizeRouterDoc({ ...validRouterDoc(), routes: [{ name: "a", models: [QWEN], enforcement: "hard" }] }, [QWEN]),
        /enforcement/,
    );
});

test("normalizeRouterDoc strict mode refuses unresolvable ids, lenient keeps them", () => {
    const doc = { ...validRouterDoc(), routes: [{ name: "cheap", models: ["ghost-model"] }] };
    assert.throws(() => normalizeRouterDoc(doc, modelsFromCatalog(fullCatalog()), { strictModels: true }), /no se resuelve/);
    const lenient = normalizeRouterDoc(doc, modelsFromCatalog(fullCatalog()), { strictModels: false });
    assert.deepEqual(lenient.routes[0].models, ["ghost-model"]);
});

test("normalizeRouterDoc heals a bare id and trims text fields", () => {
    const out = normalizeRouterDoc({
        name: " my-router ",
        displayName: " My Router ",
        description: "  ",
        routes: [{ name: "cheap", models: [" qwen3.8-flash "], when: "  x  " }],
    }, modelsFromCatalog(fullCatalog()));
    assert.equal(out.name, "my-router");
    assert.equal(out.displayName, "My Router");
    assert.equal(out.description, undefined, "a blank description is dropped");
    assert.equal(out.routes[0].models[0], QWEN);
    assert.equal(out.routes[0].when, "x");
});

test("normalizeRouterDoc ignores prototype-polluted fields on the doc", () => {
    // JSON-parsed documents carry __proto__ as a plain own property; the
    // normalizer only reads known fields, so nothing leaks into the output.
    const doc = JSON.parse('{"name":"r","routes":[{"name":"a","models":["x/y"]}],"__proto__":{"polluted":true}}');
    const out = normalizeRouterDoc(doc, []);
    assert.equal(out.polluted, undefined);
    assert.equal({}.polluted, undefined);
});

test("isSafeRouterName accepts 64-char lowercase names and rejects the rest", () => {
    assert.equal(isSafeRouterName("a".repeat(64)), true);
    assert.equal(isSafeRouterName("a".repeat(65)), false);
    assert.equal(isSafeRouterName("mixed-Case"), false);
    assert.equal(isSafeRouterName("dot.name"), false);
    assert.equal(isSafeRouterName("../escape"), false);
    assert.equal(isSafeRouterName("nul"), false);
    assert.equal(isSafeRouterName("router-nul"), true, "only exact reserved names are blocked");
});

// ============================== mergeRouting ==============================

test("mergeRouting returns the base untouched for a null/invalid patch", () => {
    assert.equal(mergeRouting(DEFAULT_ROUTING, null), DEFAULT_ROUTING);
    assert.equal(mergeRouting(DEFAULT_ROUTING, "nope"), DEFAULT_ROUTING);
});

test("mergeRouting overrides role fields and keeps the rest", () => {
    const out = mergeRouting(DEFAULT_ROUTING, { roles: { execute: { model: QWEN } } });
    assert.equal(out.roles.execute.model, QWEN);
    assert.equal(out.roles.execute.effort, DEFAULT_ROUTING.roles.execute.effort, "unmentioned fields survive");
    assert.equal(out.roles.plan.model, DEFAULT_ROUTING.roles.plan.model);
    assert.equal(out.version, DEFAULT_ROUTING.version);
});

test("mergeRouting manages role fallback arrays", () => {
    const withFallback = mergeRouting(DEFAULT_ROUTING, { roles: { verify: { fallback: [QWEN, "", GLM] } } });
    assert.deepEqual(withFallback.roles.verify.fallback, [QWEN, GLM], "falsy entries filtered");
    const cleared = mergeRouting(withFallback, { roles: { verify: { fallback: null } } });
    assert.equal("fallback" in cleared.roles.verify, false);
});

test("mergeRouting patches subagent entries field-wise", () => {
    const base = routingWithAgents({ explore: { model: QWEN, effortLevel: "low", modelPolicy: "required" } });
    const out = mergeRouting(base, { subagents: { agents: { explore: { effortLevel: "high", modelPolicy: null } } } });
    assert.deepEqual(out.subagents.agents.explore, { model: QWEN, effortLevel: "high" }, "null unsets the field");
});

test("mergeRouting creates unknown subagent entries and deletes with null", () => {
    const added = mergeRouting(DEFAULT_ROUTING, { subagents: { agents: { custom: { model: QWEN } } } });
    assert.deepEqual(added.subagents.agents.custom, { model: QWEN });
    const removed = mergeRouting(added, { subagents: { agents: { custom: null } } });
    assert.equal("custom" in removed.subagents.agents, false);
});

test("mergeRouting keeps a fallback array as an ordered duplicate-free list", () => {
    const out = mergeRouting(DEFAULT_ROUTING, {
        subagents: { agents: { task: { fallback: [QWEN, "", FLASH] } } },
    });
    assert.deepEqual(out.subagents.agents.task.fallback, [QWEN, FLASH]);
});

test("mergeRouting ignores __proto__/constructor keys on agent patches", () => {
    const malicious = JSON.parse(
        '{"subagents":{"agents":{"__proto__":{"polluted":true},"constructor":{"x":1}}}}',
    );
    const out = mergeRouting(DEFAULT_ROUTING, malicious);
    assert.equal(out.polluted, undefined);
    assert.equal({}.polluted, undefined);
    assert.equal(Object.getPrototypeOf(out.subagents.agents), Object.prototype);
});

test("mergeRouting ignores __proto__ keys on providerLabels", () => {
    const malicious = JSON.parse('{"providerLabels":{"__proto__":{"leak":true},"good":"Good "}}');
    const out = mergeRouting(DEFAULT_ROUTING, malicious);
    assert.equal(out.providerLabels.leak, undefined);
    assert.equal(out.providerLabels.good, "Good", "labels are trimmed");
    const cleared = mergeRouting(out, { providerLabels: { good: null, blank: "   " } });
    assert.equal("good" in cleared.providerLabels, false);
    assert.equal("blank" in cleared.providerLabels, false, "blank labels ignored");
});

test("mergeRouting validates numeric subagent settings", () => {
    const ok = mergeRouting(DEFAULT_ROUTING, { subagents: { maxConcurrency: 8, maxDepth: 2 } });
    assert.equal(ok.subagents.maxConcurrency, 8);
    assert.equal(ok.subagents.maxDepth, 2);
    const ignored = mergeRouting(DEFAULT_ROUTING, { subagents: { maxConcurrency: 0, maxDepth: "4" } });
    assert.equal(ignored.subagents.maxConcurrency, DEFAULT_ROUTING.subagents.maxConcurrency);
    assert.equal("maxDepth" in ignored.subagents, false);
    const cleared = mergeRouting(ok, { subagents: { maxConcurrency: null } });
    assert.equal("maxConcurrency" in cleared.subagents, false);
});

test("mergeRouting replaces disabledSubagents wholesale", () => {
    const out = mergeRouting(DEFAULT_ROUTING, { subagents: { disabledSubagents: ["explore"] } });
    assert.deepEqual(out.subagents.disabledSubagents, ["explore"]);
});

test("mergeRouting treats activeRouter as a whole document", () => {
    const router = { name: "r1", switching: "auto", routes: [{ name: "a", models: [QWEN], enforcement: "preferred" }] };
    const withRouter = mergeRouting(DEFAULT_ROUTING, { activeRouter: router });
    assert.deepEqual(withRouter.activeRouter, router);
    const kept = mergeRouting(withRouter, { roles: { execute: { model: QWEN } } });
    assert.deepEqual(kept.activeRouter, router, "unrelated patches preserve it");
    const cleared = mergeRouting(withRouter, { activeRouter: null });
    assert.equal("activeRouter" in cleared, false);
});

test("mergeRouting does not leak references into the base", () => {
    const before = JSON.stringify(DEFAULT_ROUTING);
    mergeRouting(DEFAULT_ROUTING, { roles: { plan: { model: QWEN } }, providerLabels: { x: "y" } });
    assert.equal(JSON.stringify(DEFAULT_ROUTING), before);
});

// ============================== persistRouting ==============================

test("saveRouting writes valid JSON and loadRouting reads it back", async () => {
    setDefaultCatalogLoader(null);
    await resetRouting();
    const saved = await saveRouting({ roles: { execute: { model: QWEN } } });
    assert.equal(saved.roles.execute.model, QWEN);
    const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(onDisk.roles.execute.model, QWEN);
    const reloaded = await loadRouting();
    assert.equal(reloaded.roles.execute.model, QWEN);
});

test("saveRouting normalizes bare ids against the catalog before persisting", async () => {
    setDefaultCatalogLoader(async () => fullCatalog());
    await saveRouting({ roles: { verify: { model: "mimo-v2.6-flash" } } });
    const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(onDisk.roles.verify.model, MIMO, "write path heals, not just the read path");
    setDefaultCatalogLoader(null);
});

test("saveRouting creates a .bak of the previous content (rollback material)", async () => {
    setDefaultCatalogLoader(null);
    await saveRouting({ roles: { plan: { model: GLM } } });
    const before = await readFile(ROUTING_FILE, "utf8");
    await saveRouting({ roles: { plan: { model: QWEN } } });
    const reloaded = await loadRouting();
    assert.equal(reloaded.roles.plan.model, QWEN);
    const bak = await readFile(ROUTING_BAK_FILE, "utf8");
    assert.equal(bak, before, "the backup holds the last known-good document byte-for-byte");
    assert.ok(bak.includes(GLM));
});

test("concurrent saveRouting calls leave a consistent, loadable file", async () => {
    setDefaultCatalogLoader(null);
    // Windows can refuse a rename while another task holds the target open
    // (EPERM): a transient lock, not corruption. What must never happen is a
    // half-written routing.json, so every call is tolerated and the file is
    // then verified to be whole and loadable.
    const results = await Promise.allSettled([
        saveRouting({ roles: { execute: { model: QWEN } } }),
        saveRouting({ roles: { orchestrate: { model: FLASH } } }),
        saveRouting({ subagents: { maxConcurrency: 6 } }),
    ]);
    assert.ok(results.some((r) => r.status === "fulfilled"), "at least one save must land");
    const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(typeof onDisk.roles.execute.model, "string", "atomic tmp+rename never interleaves");
    const reloaded = await loadRouting();
    assert.ok(reloaded.roles.plan.model, "file still merges cleanly over the defaults");
});

test("routingRevision fingerprints disk content and changes on save", async () => {
    setDefaultCatalogLoader(null);
    await resetRouting();
    const first = await routingRevision();
    await saveRouting({ roles: { execute: { model: QWEN } } });
    const second = await routingRevision();
    assert.notEqual(first, second);
    assert.match(second, /^[0-9a-f]{16}$/);
});

test("resetRouting writes defaults and clears persisted overrides", async () => {
    setDefaultCatalogLoader(null);
    await saveRouting({ roles: { execute: { model: QWEN } } });
    await resetRouting();
    const reloaded = await loadRouting();
    assert.equal(reloaded.roles.execute.model, DEFAULT_ROUTING.roles.execute.model);
});

// ============================== model-id healing ==============================

test("resolveModelId exact hit wins and prefixed ids are never remapped", () => {
    const models = [{ id: QWEN }, { id: "copilot/qwen3.8-flash" }];
    assert.equal(resolveModelId(QWEN, models), QWEN);
    assert.equal(resolveModelId("other/zzz", models), "other/zzz");
});

test("resolveModelId heals a unique bare id and keeps ambiguous ones", () => {
    assert.equal(resolveModelId("qwen3.8-flash", [{ id: QWEN }]), QWEN);
    assert.equal(
        resolveModelId("qwen3.8-flash", [{ id: QWEN }, { id: "other/qwen3.8-flash" }]),
        "qwen3.8-flash",
        "two matches must not be guessed",
    );
    assert.equal(resolveModelId("missing", [{ id: QWEN }]), "missing");
});

test("resolveModelId is a no-op on an empty catalog or non-string id", () => {
    assert.equal(resolveModelId(QWEN, []), QWEN);
    assert.equal(resolveModelId(null, [{ id: QWEN }]), null);
    assert.equal(resolveModelId("", [{ id: QWEN }]), "");
});

test("resolveOrNull reports failure as null instead of passing the id through", () => {
    const models = [{ id: QWEN }, { id: "other/qwen3.8-flash" }];
    assert.equal(resolveOrNull("qwen3.8-flash", models), null, "ambiguous");
    assert.equal(resolveOrNull("ghost", models), null);
    assert.equal(resolveOrNull("x/ghost", models), "x/ghost", "prefixed ids always accepted");
    assert.equal(resolveOrNull("any", []), "any", "empty catalog is a strict no-op");
    assert.equal(resolveOrNull(undefined, models), null);
});

test("normalizeRoutingModels heals ids and drops unhonorable efforts", () => {
    const models = [{ id: QWEN }, { id: FLASH, effortOptions: ["low", "medium"] }];
    const routing = {
        roles: { execute: { model: "qwen3.8-flash", effort: "banana", fallback: ["deepseek-v4-flash", "ghost"] } },
        subagents: { agents: { explore: { model: FLASH, effortLevel: "max" } } },
    };
    const out = normalizeRoutingModels(routing, models);
    assert.equal(out.roles.execute.model, QWEN);
    assert.equal(out.roles.execute.effort, undefined, "invalid effort never round-trips");
    assert.deepEqual(out.roles.execute.fallback, [FLASH, "ghost"]);
    assert.equal(out.subagents.agents.explore.effortLevel, undefined, "max not in the model effortOptions");
    assert.equal(routing.roles.execute.model, "qwen3.8-flash", "input object untouched");
});

test("normalizeRoutingModels is a strict no-op without a catalog", () => {
    const routing = { roles: { execute: { model: "qwen3.8-flash", effort: "banana" } } };
    assert.equal(normalizeRoutingModels(routing, []), routing);
    assert.equal(normalizeRoutingModels(null, [{ id: QWEN }]), null);
});

// ============================== catalog helpers ==============================

test("normalizeCatalog groups BYOK ids by provider and marks them external", () => {
    const catalog = normalizeCatalog({
        list: [
            { id: "copilot-model", name: "Copilot Model" },
            { id: QWEN },
            { id: FLASH },
            { id: "hidden/x", model_picker_enabled: false },
            null,
            { noId: true },
        ],
        providers: [{ id: PROVIDER, label: "My provider", ordering: 2 }],
        modelPriceCategories: [{ id: "copilot-model", priceCategory: "low" }],
    });
    assert.equal(catalog.length, 2);
    const [gh, byok] = catalog;
    assert.equal(gh.label, "GitHub Copilot");
    assert.equal(gh.models[0].tier, "low");
    assert.equal(byok.id, PROVIDER);
    assert.equal(byok.label, "My provider", "runtime descriptor label wins");
    assert.equal(byok.models.length, 2);
    assert.equal(byok.models[0].label, "deepseek-v4-flash", "BYOK label is the id basename, sorted");
    assert.equal(byok.models[0].external, true);
    assert.equal(byok.models[0].tier, "byok");
    assert.equal(modelsFromCatalog(catalog).length, 3);
});

test("normalizeCatalog tolerates a missing or malformed model list", () => {
    assert.deepEqual(normalizeCatalog(undefined), []);
    assert.deepEqual(modelsFromCatalog(null), []);
});

test("buildFallbackCatalog groups the offline defaults under GitHub Copilot", () => {
    const catalog = buildFallbackCatalog();
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].id, "copilot");
    assert.ok(catalog[0].models.length >= 2);
});

test("fallbackProviderLabel shortens UUIDs and long ids", () => {
    assert.equal(fallbackProviderLabel(""), "BYOK · (sin etiqueta)");
    assert.equal(fallbackProviderLabel("c086edfb-7e83-4b80-a34e-3fd2b0c988bf"), "BYOK · c086edfb");
    assert.equal(fallbackProviderLabel("x".repeat(40)), `BYOK · ${"x".repeat(12)}…`);
    assert.equal(fallbackProviderLabel("nan-builders"), "nan-builders");
});

test("expensiveModelIds lists only high/very_high tiers", () => {
    const ids = expensiveModelIds([
        { id: "copilot", models: [{ id: "a", tier: "low" }, { id: "b", tier: "high" }, { id: "c", tier: "very_high" }] },
    ]);
    assert.deepEqual(ids, ["b", "c"]);
});

// ============================== defaults, prose, wire ==============================

test("defaultRoutingFor returns the static defaults for an empty catalog", () => {
    assert.equal(defaultRoutingFor([]), DEFAULT_ROUTING);
});

test("defaultRoutingFor heals stage models against a live catalog", () => {
    const out = defaultRoutingFor(catalogWith(QWEN));
    assert.equal(out.roles.execute.model, QWEN);
    assert.equal(out.subagents.agents["code-review"].model, QWEN);
    assert.equal(
        out.roles.orchestrate.model,
        DEFAULT_ROUTING.roles.orchestrate.model,
        "no catalog match keeps the requested id",
    );
});

test("policyProse renders enforced/advisory pins, fallback permission and budget lines", () => {
    const routing = routingWithAgents({
        explore: { model: QWEN, modelPolicy: "required", fallback: [FLASH] },
        task: { model: FLASH, modelPolicy: "preferred" },
        "no-model": {},
    });
    const prose = policyProse(routing, [
        { id: "copilot", models: [{ id: SONNET, tier: "high" }] },
        { id: PROVIDER, models: [{ id: FLASH, external: true, tier: "byok" }] },
    ]);
    assert.match(prose, /^<model-routing-policy>\n/);
    assert.match(prose, /- explore -> .* \(enforced\)/);
    assert.match(prose, /- task -> .* \(advisory\)/);
    assert.match(prose, /you may also use: .*deepseek-v4-flash/);
    assert.match(prose, /Avoid these high\/very-high cost models.*claude-sonnet-5\.5/);
    assert.match(prose, /not billed against the Copilot plan/);
    assert.doesNotMatch(prose, /no-model/, "agents without a model are omitted");
    for (const role of WORKFLOW_ROLES) assert.ok(prose.includes(routing.roles[role].model));
});

test("policyProse includes active router lines and the in-flight limitation", () => {
    const prose = policyProse({
        ...DEFAULT_ROUTING,
        activeRouter: {
            name: "r1",
            displayName: "R One",
            switching: "auto",
            routes: [{ name: "cheap", models: [QWEN], when: "bulk", effort: "low", enforcement: "required" }],
        },
    }, []);
    assert.match(prose, /Active router: "R One" \(switching: auto\)/);
    assert.match(prose, /cheap: models .*\(effort: low\) \(required\)/);
    assert.match(prose, /cheap when: bulk/);
    assert.match(prose, /cannot re-route a turn that is already in flight/);
});

test("toSubagentSettings projects wire shape and skips unpinned agents", () => {
    const out = toSubagentSettings(routingWithAgents({
        explore: { model: QWEN, effortLevel: "low", contextTier: "inherit", modelPolicy: "required" },
        task: { model: "", contextTier: "long_context" },
        plan: { model: FLASH },
    }));
    assert.deepEqual(out.agents.explore, { model: QWEN, effortLevel: "low", contextTier: "inherit", modelPolicy: "required" });
    assert.equal("task" in out.agents, false, "an entry without a model never reaches the wire");
    assert.deepEqual(out.agents.plan, { model: FLASH });
    assert.equal(out.maxConcurrency, DEFAULT_ROUTING.subagents.maxConcurrency);

    const withLimits = toSubagentSettings({
        subagents: { agents: {}, disabledSubagents: ["explore"], maxConcurrency: 3, maxDepth: 2 },
    });
    assert.deepEqual(withLimits.disabledSubagents, ["explore"]);
    assert.equal(withLimits.maxConcurrency, 3);
    assert.equal(withLimits.maxDepth, 2);
});

// ============================== routers: apply / decide ==============================

const appliedRouter = () => ({
    name: "r1",
    switching: "auto",
    routes: [
        { name: "plan-deep", models: [GLM], effort: "max", guidance: "architecture" },
        { name: "verify-check", models: [MIMO] },
        { name: "bulk-quick", models: [QWEN], when: "mechanical edits" },
    ],
});

test("applyRouterPatch maps routes to roles and snapshots the active router", () => {
    const { patch, unresolved, matched } = applyRouterPatch(appliedRouter(), fullCatalog());
    assert.deepEqual(unresolved, []);
    assert.equal(patch.roles.plan.model, GLM);
    assert.equal(patch.roles.plan.effort, "max");
    assert.equal(patch.roles.verify.model, MIMO);
    assert.equal(patch.roles.execute.model, QWEN);
    assert.equal(patch.activeRouter.name, "r1");
    assert.equal(patch.activeRouter.switching, "auto");
    assert.equal(patch.activeRouter.routes.length, 3);
    assert.ok(Object.keys(matched).length >= 3);
});

test("applyRouterPatch leaves roles with unresolvable ids unpinned and reports them", () => {
    const router = { name: "r", switching: "manual", routes: [{ name: "plan", models: ["ghost-model"] }] };
    const { patch, unresolved } = applyRouterPatch(router, fullCatalog());
    assert.deepEqual(unresolved, ["ghost-model"]);
    assert.equal(patch.roles.plan, undefined);
    assert.ok(patch.activeRouter, "the snapshot still travels");
});

test("applyRouterPatch rejects a router without routes", () => {
    assert.throws(() => applyRouterPatch({ name: "r", routes: [] }, []), ClientError);
    assert.throws(() => applyRouterPatch(null, []), ClientError);
});

test("routerDecidePrompt lists routes with when/guidance and the strict JSON contract", () => {
    const prompt = routerDecidePrompt(appliedRouter(), "fix a typo", "execute");
    assert.match(prompt, /- bulk-quick: models .*/);
    assert.match(prompt, /when: mechanical edits/);
    assert.match(prompt, /guidance: architecture/);
    assert.match(prompt, /"route": "<route name>"/);
    assert.match(prompt, /Stage: execute/);
    assert.match(prompt, /Task: fix a typo/);
});

test("parseRouteDecision accepts fenced/prose answers and matches case-insensitively", () => {
    const router = appliedRouter();
    assert.deepEqual(
        parseRouteDecision('```json\n{"route":"BULK-Quick","reason":"Trivial"}\n```', router),
        { route: "bulk-quick", model: QWEN, effort: null, reason: "Trivial" },
    );
    assert.equal(parseRouteDecision('I choose {"route":"plan-deep"} because reasons', router).route, "plan-deep");
});

test("parseRouteDecision returns null for anything that does not name a real route", () => {
    const router = appliedRouter();
    assert.equal(parseRouteDecision("no json here", router), null);
    assert.equal(parseRouteDecision('{"route":"nonexistent"}', router), null);
    assert.equal(parseRouteDecision('{"route":""}', router), null);
    assert.equal(parseRouteDecision('{"reason":"no route field"}', router), null);
    assert.equal(parseRouteDecision("{}", router), null);
    assert.equal(parseRouteDecision('{"route":"plan-deep"}', { routes: [] }), null);
});

// ============================== constants sanity ==============================

test("core constants match the documented contract", () => {
    assert.deepEqual(WORKFLOW_ROLES, ["orchestrate", "plan", "execute", "verify"]);
    assert.ok(EFFORT_LEVELS.includes("xhigh") && EFFORT_LEVELS.includes("max"));
    assert.equal(core.MODEL_POLICIES.join(","), "required,preferred");
});

// ============================== teardown ==============================

after(async () => {
    setDefaultCatalogLoader(null);
    await removeTempDir(home);
});

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-normalization-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const {
    ROUTING_FILE,
    catalogDiagnostics,
    loadRouting,
    normalizeRoutingModels,
    resolveModelId,
    saveRouting,
    setDefaultCatalogLoader,
    isNormalizationCacheEnabled,
    setNormalizationCacheTtl,
    clearNormalizationCache,
    normalizationCacheStats,
} = await import("../routing.mjs");

const PROVIDER = "c086edfb-7e83-4b80-a34e-3fd2b0c988bf";
const CANONICAL = `${PROVIDER}/qwen3.8-flash`;
const GLM = `${PROVIDER}/glm5.3-flash`;

/** A single-provider catalog: bare basenames are unique inside it. */
const providerCatalog = () => [
    {
        id: PROVIDER,
        label: "BYOK provider",
        models: [
            { id: CANONICAL },
            { id: `${PROVIDER}/glm5.3-flash` },
            { id: "copilot-model" },
        ],
    },
];

/**
 * Issue #80 catalog: one model declares a restricted `effortOptions` list and
 * another declares none, so effort healing can be told apart from the global
 * allowlist fallback.
 */
const effortCatalog = () => [
    {
        id: PROVIDER,
        label: "BYOK provider",
        models: [
            { id: CANONICAL, effortOptions: ["low", "medium"] },
            { id: GLM },
        ],
    },
];

after(async () => {
    await removeTempDir(home);
});

/** Runs `body` with the given catalog installed, then clears it again. */
async function withCatalog(catalog, body) {
    setDefaultCatalogLoader(catalog ? async () => catalog : null);
    try {
        return await body();
    } finally {
        setDefaultCatalogLoader(null);
    }
}

test("resolveModelId heals a bare id only when the catalog match is unique", () => {
    const models = providerCatalog().flatMap((group) => group.models);
    assert.equal(resolveModelId(CANONICAL, models), CANONICAL);
    assert.equal(resolveModelId("qwen3.8-flash", models), CANONICAL);
    assert.equal(resolveModelId("copilot-model", models), "copilot-model");
    // A provider-qualified id is never remapped onto another provider.
    assert.equal(resolveModelId("other/qwen3.8-flash", models), "other/qwen3.8-flash");
    // Ambiguous basename: two providers expose the same model.
    const ambiguous = [
        { models: [{ id: "p1/qwen3.8-flash" }] },
        { models: [{ id: "p2/qwen3.8-flash" }] },
    ].flatMap((group) => group.models);
    assert.equal(resolveModelId("qwen3.8-flash", ambiguous), "qwen3.8-flash");
    // No catalog, unknown name, and non-string inputs are strict no-ops.
    assert.equal(resolveModelId("qwen3.8-flash", []), "qwen3.8-flash");
    assert.equal(resolveModelId("not-a-model", models), "not-a-model");
    assert.equal(resolveModelId("", models), "");
    assert.equal(resolveModelId(undefined, models), undefined);
});

test("saveRouting persists the catalog-canonical id for a bare patch", async () => {
    await withCatalog(providerCatalog(), async () => {
        const routing = await saveRouting({
            roles: {
                plan: { model: "qwen3.8-flash", effort: "low", fallback: ["glm5.3-flash", "unknown/x"] },
            },
            subagents: {
                agents: { explore: { model: "qwen3.8-flash", modelPolicy: "required" } },
            },
        });

        assert.equal(routing.roles.plan.model, CANONICAL);
        // Fallback ids heal too; an unresolvable id stays verbatim, order kept.
        assert.deepEqual(routing.roles.plan.fallback, [`${PROVIDER}/glm5.3-flash`, "unknown/x"]);
        assert.equal(routing.subagents.agents.explore.model, CANONICAL);

        const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
        assert.equal(onDisk.roles.plan.model, CANONICAL);
        assert.deepEqual(onDisk.roles.plan.fallback, [`${PROVIDER}/glm5.3-flash`, "unknown/x"]);
        assert.equal(onDisk.subagents.agents.explore.model, CANONICAL);
    });
});

test("saveRouting leaves already-prefixed ids untouched", async () => {
    await withCatalog(providerCatalog(), async () => {
        const routing = await saveRouting({
            roles: { verify: { model: CANONICAL, effort: "medium" } },
        });
        assert.equal(routing.roles.verify.model, CANONICAL);
    });
});

test("saveRouting rejects an ambiguous bare id instead of guessing (issue #388)", async () => {
    const twoProviders = [
        { id: "p1", models: [{ id: "p1/qwen3.8-flash" }] },
        { id: "p2", models: [{ id: "p2/qwen3.8-flash" }] },
    ];
    await withCatalog(twoProviders, async () => {
        // Issue #388: a bare id the catalog cannot resolve uniquely must never
        // persist silently; the save is refused and routing.json stays untouched.
        const before = JSON.stringify({ version: 1, roles: { execute: { model: "p1/qwen3.8-flash" } } });
        await writeFile(ROUTING_FILE, before);
        await assert.rejects(
            () => saveRouting({
                roles: { execute: { model: "qwen3.8-flash", fallback: ["qwen3.8-flash"] } },
            }),
            (error) => {
                assert.match(error.message, /roles\.execute\.model/);
                assert.match(error.message, /roles\.execute\.fallback\[0\]/);
                return true;
            },
        );
        const after = await readFile(ROUTING_FILE, "utf8");
        assert.equal(after, before, "the rejected save must not touch routing.json");
    });
});

test("saveRouting does nothing to ids when no catalog is available", async () => {
    await withCatalog(null, async () => {
        const routing = await saveRouting({
            roles: { execute: { model: "qwen3.8-flash", fallback: ["glm5.3-flash"] } },
        });
        assert.equal(routing.roles.execute.model, "qwen3.8-flash");
        assert.deepEqual(routing.roles.execute.fallback, ["glm5.3-flash"]);
    });

    await withCatalog([{ id: "empty", models: [] }], async () => {
        const routing = await saveRouting({ roles: { execute: { model: "qwen3.8-flash" } } });
        assert.equal(routing.roles.execute.model, "qwen3.8-flash");
    });
});

// Issue #80 — the reasoning-effort pin is healed server-side the same way the
// model pin is: a value the pinned model cannot honor never persists.
test("normalizeRoutingModels keeps an effort the pinned model can honor", () => {
    const models = effortCatalog().flatMap((group) => group.models);
    const next = normalizeRoutingModels({
        roles: { plan: { model: CANONICAL, effort: "medium" } },
        subagents: { agents: { explore: { model: GLM, effortLevel: "high" } } },
    }, models);
    // CANONICAL declares low/medium, so medium survives. GLM declares no
    // effortOptions, so the global allowlist applies and high survives.
    assert.equal(next.roles.plan.effort, "medium");
    assert.equal(next.subagents.agents.explore.effortLevel, "high");
});

test("normalizeRoutingModels drops an effort the pinned model cannot honor", () => {
    const models = effortCatalog().flatMap((group) => group.models);
    const next = normalizeRoutingModels({
        roles: { plan: { model: CANONICAL, effort: "high" } },
        subagents: { agents: { explore: { model: CANONICAL, effortLevel: "max" } } },
    }, models);
    // high/max are outside CANONICAL's low/medium, so both pins are removed.
    assert.equal("effort" in next.roles.plan, false);
    assert.equal("effortLevel" in next.subagents.agents.explore, false);
    // The rest of each entry is untouched.
    assert.equal(next.roles.plan.model, CANONICAL);
    assert.equal(next.subagents.agents.explore.model, CANONICAL);
});

test("normalizeRoutingModels drops a malformed effort but is a no-op without a catalog", () => {
    const models = effortCatalog().flatMap((group) => group.models);
    const routing = { roles: { plan: { model: CANONICAL, effort: "ultra" } } };
    assert.equal("effort" in normalizeRoutingModels(routing, models).roles.plan, false);
    // An empty catalog makes normalization a strict no-op, matching the model-id
    // behavior: an unvalidated effort is left exactly as persisted.
    assert.equal(normalizeRoutingModels(routing, []).roles.plan.effort, "ultra");
});

test("saveRouting persists a compatible effort pin and drops an incompatible one", async () => {
    await withCatalog(effortCatalog(), async () => {
        await saveRouting({
            roles: {
                plan: { model: CANONICAL, effort: "medium" },   // declared → kept
                execute: { model: CANONICAL, effort: "high" },  // not declared → dropped
                verify: { model: GLM, effort: "high" },         // no effortOptions → allowlist → kept
            },
        });
        const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
        assert.equal(onDisk.roles.plan.effort, "medium");
        assert.equal("effort" in onDisk.roles.execute, false);
        assert.equal(onDisk.roles.verify.effort, "high");
    });
});

test("loadRouting heals a bare routing.json in memory without rewriting the file", async () => {
    const bare = JSON.stringify({
        version: 1,
        roles: { plan: { model: "qwen3.8-flash", effort: "low", fallback: ["glm5.3-flash"] } },
        subagents: { agents: { explore: { model: "qwen3.8-flash", modelPolicy: "required" } } },
    });
    await writeFile(ROUTING_FILE, bare, "utf8");

    await withCatalog(providerCatalog(), async () => {
        const routing = await loadRouting();
        assert.equal(routing.roles.plan.model, CANONICAL);
        assert.deepEqual(routing.roles.plan.fallback, [`${PROVIDER}/glm5.3-flash`]);
        assert.equal(routing.subagents.agents.explore.model, CANONICAL);
        // The read path must not write: the persisted file is byte-identical.
        assert.equal(await readFile(ROUTING_FILE, "utf8"), bare);
    });

    // Without a catalog the same file loads verbatim.
    await withCatalog(null, async () => {
        const routing = await loadRouting();
        assert.equal(routing.roles.plan.model, "qwen3.8-flash");
    });
});

test("catalog diagnostics report availability for subagent pins", () => {
    const routing = {
        roles: { orchestrate: { model: "byok/deepseek-v4-flash" } },
        subagents: {
            agents: {
                explore: { model: "byok/qwen3.8-flash", modelPolicy: "required" },
                task: { model: "byok/not-listed", modelPolicy: "preferred" },
                research: {},
            },
        },
    };
    const live = catalogDiagnostics(routing, {
        source: "live",
        fetchedAt: "2026-11-02T00:00:00.000Z",
        providers: [{
            id: "byok",
            label: "BYOK",
            models: [{ id: "byok/deepseek-v4-flash" }, { id: "byok/qwen3.8-flash" }],
        }],
    });
    assert.equal(live.roles.orchestrate.available, true);
    assert.equal(live.subagents.explore.model, "byok/qwen3.8-flash");
    assert.equal(live.subagents.explore.modelPolicy, "required");
    assert.equal(live.subagents.explore.available, true);
    assert.equal(live.subagents.task.available, false);
    assert.equal(live.subagents.task.modelPolicy, "preferred");
    // Entries without a pinned model are not diagnostics.
    assert.equal("research" in live.subagents, false);

    const fallback = catalogDiagnostics(routing, {
        source: "fallback",
        providers: [{ models: [{ id: "byok/qwen3.8-flash" }] }],
    });
    assert.equal(fallback.roles.orchestrate.available, null);
    assert.equal(fallback.subagents.explore.available, null);
    assert.equal(fallback.subagents.task.available, null);
});

// Issue #894 — in-process cache for normalizeRoutingModels (bench #888).
// The cache keys on (routing, models) reference identity with a TTL; every
// test below restores cache state so the rest of the suite is unaffected.
test("normalizeRoutingModels cache: repeated identical inputs hit and yield the same result", () => {
    clearNormalizationCache();
    setNormalizationCacheTtl(60_000);
    const models = providerCatalog().flatMap((group) => group.models);
    const routing = { version: 1, roles: { plan: { model: "qwen3.8-flash", fallback: ["glm5.3-flash"] } } };

    const first = normalizeRoutingModels(routing, models);
    assert.equal(normalizationCacheStats().misses, 1);
    const second = normalizeRoutingModels(routing, models);
    const stats = normalizationCacheStats();
    assert.equal(stats.hits, 1, "the second identical call must be served from the cache");
    assert.equal(stats.misses, 1);
    // Same healed content as a cold run, but a fresh object the caller may mutate.
    assert.deepEqual(second, first);
    assert.notEqual(second, first);
    clearNormalizationCache();
    setNormalizationCacheTtl(5000);
});

test("normalizeRoutingModels cache: mutation of a hit result never corrupts later hits", () => {
    clearNormalizationCache();
    setNormalizationCacheTtl(60_000);
    const models = providerCatalog().flatMap((group) => group.models);
    const routing = { version: 1, roles: { plan: { model: "qwen3.8-flash", fallback: ["glm5.3-flash"] } } };

    const first = normalizeRoutingModels(routing, models);
    first.roles.plan.model = "tampered/x";
    first.roles.plan.fallback.push("tampered/y");
    // Any nested field is protected, not just model/fallback: mutating a
    // top-level object (providerLabels) or an unknown nested entry field must
    // not leak into the cached entry or later hits.
    first.providerLabels = { [PROVIDER]: "tampered" };
    first.roles.plan.unknownNested = { touched: true };
    const second = normalizeRoutingModels(routing, models);
    assert.equal(second.roles.plan.model, CANONICAL);
    assert.deepEqual(second.roles.plan.fallback, [`${PROVIDER}/glm5.3-flash`]);
    assert.equal(second.providerLabels, undefined);
    assert.equal(second.roles.plan.unknownNested, undefined);
    clearNormalizationCache();
    setNormalizationCacheTtl(5000);
});

test("normalizeRoutingModels cache: a new catalog array or routing object misses (invalidation)", () => {
    clearNormalizationCache();
    setNormalizationCacheTtl(60_000);
    const models = providerCatalog().flatMap((group) => group.models);
    const routing = { version: 1, roles: { plan: { model: "qwen3.8-flash" } } };

    normalizeRoutingModels(routing, models);
    // Same routing object, refreshed catalog array: must recompute.
    const refreshedModels = models.map((model) => ({ ...model }));
    const healed = normalizeRoutingModels(routing, refreshedModels);
    assert.equal(normalizationCacheStats().hits, 0);
    assert.equal(normalizationCacheStats().misses, 2);
    assert.equal(healed.roles.plan.model, CANONICAL);
    // Distinct routing object: also a miss.
    normalizeRoutingModels({ version: 1, roles: { plan: { model: "qwen3.8-flash" } } }, models);
    assert.equal(normalizationCacheStats().misses, 3);
    clearNormalizationCache();
    setNormalizationCacheTtl(5000);
});

test("normalizeRoutingModels cache: TTL expiry forces recomputation", async () => {
    clearNormalizationCache();
    setNormalizationCacheTtl(0); // every entry expires immediately
    const models = providerCatalog().flatMap((group) => group.models);
    const routing = { version: 1, roles: { plan: { model: "qwen3.8-flash" } } };

    normalizeRoutingModels(routing, models);
    normalizeRoutingModels(routing, models);
    const stats = normalizationCacheStats();
    assert.equal(stats.hits, 0);
    assert.equal(stats.misses, 2);
    // A live TTL serves the second call again.
    setNormalizationCacheTtl(60_000);
    clearNormalizationCache();
    normalizeRoutingModels(routing, models);
    normalizeRoutingModels(routing, models);
    assert.equal(normalizationCacheStats().hits, 1);
    clearNormalizationCache();
    setNormalizationCacheTtl(5000);
});

test("normalizeRoutingModels: cache disabled via env yields identical behavior", () => {
    clearNormalizationCache();
    const previous = process.env.COPILOT_ROUTING_NORMALIZE_CACHE;
    process.env.COPILOT_ROUTING_NORMALIZE_CACHE = "0";
    try {
        assert.equal(isNormalizationCacheEnabled(), false);
        const models = providerCatalog().flatMap((group) => group.models);
        const routing = {
            version: 1,
            roles: { plan: { model: "qwen3.8-flash", effort: "low", fallback: ["glm5.3-flash"] } },
            subagents: { agents: { explore: { model: "qwen3.8-flash" } } },
        };
        const withCacheOff = normalizeRoutingModels(routing, models);
        // Disabled mode must not touch the cache at all.
        const stats = normalizationCacheStats();
        assert.equal(stats.hits, 0);
        assert.equal(stats.misses, 0);
        assert.equal(stats.entries, 0);
        // Behavior identical to the cached computation.
        assert.equal(withCacheOff.roles.plan.model, CANONICAL);
        assert.equal(withCacheOff.roles.plan.effort, "low");
        assert.deepEqual(withCacheOff.roles.plan.fallback, [`${PROVIDER}/glm5.3-flash`]);
        assert.equal(withCacheOff.subagents.agents.explore.model, CANONICAL);
    } finally {
        if (previous === undefined) delete process.env.COPILOT_ROUTING_NORMALIZE_CACHE;
        else process.env.COPILOT_ROUTING_NORMALIZE_CACHE = previous;
        clearNormalizationCache();
    }
});

test("normalizeRoutingModels cache: bounded size evicts the oldest entry", () => {
    clearNormalizationCache();
    setNormalizationCacheTtl(60_000);
    const models = providerCatalog().flatMap((group) => group.models);
    // Fill beyond the 32-entry cap with distinct routing objects.
    for (let i = 0; i < 40; i++) {
        normalizeRoutingModels({ version: 1, roles: { plan: { model: `role-${i}` } } }, models);
    }
    assert.ok(normalizationCacheStats().entries <= 32, "the cache must stay bounded");
    assert.equal(normalizationCacheStats().misses, 40);
    clearNormalizationCache();
    setNormalizationCacheTtl(5000);
});

// Issue #63 — fallbackProviderLabel renders opaque BYOK ids readably.
test("fallbackProviderLabel marks BYOK providers with a short readable label", async () => {
    const { fallbackProviderLabel } = await import("../routing.mjs");
    // Empty / missing id collapses to a catalog-recognizable "BYOK · …" tag
    // (issue #83 fixed the bare "BYOK" that no prefix check could match).
    assert.equal(fallbackProviderLabel(""), "BYOK · (sin etiqueta)");
    assert.equal(fallbackProviderLabel(undefined), "BYOK · (sin etiqueta)");
    assert.equal(fallbackProviderLabel(null), "BYOK · (sin etiqueta)");
    // A canonical UUID is truncated to its first 8 hex chars.
    assert.equal(
        fallbackProviderLabel("c086edfb-7e83-4b80-a34e-3fd2b0c988bf"),
        "BYOK · c086edfb",
    );
    // A long non-UUID id (e.g. a hostname) is cut with an ellipsis.
    assert.equal(
        fallbackProviderLabel("nan-builders.example.internal"),
        "BYOK · nan-builders…",
    );
    // A short, human-readable id is passed through verbatim.
    assert.equal(fallbackProviderLabel("nanbuilders"), "nanbuilders");
});

// Issue #83 — an empty provider label must produce a fallback the catalog
// recognizes. The renderer detects auto-generated fallback labels by the
// "BYOK · " prefix (client-core AUTO_PROVIDER_PREFIX / client-catalog), so the
// bare "BYOK" tag was never recognized as a fallback.
test("fallbackProviderLabel returns a catalog-recognizable label for an empty id", async () => {
    const { fallbackProviderLabel } = await import("../routing.mjs");
    for (const empty of ["", undefined, null, "   "]) {
        const label = fallbackProviderLabel(empty);
        assert.notEqual(label, "BYOK", `empty id ${JSON.stringify(empty)} must not collapse to bare "BYOK"`);
        assert.equal(
            label.indexOf("BYOK ·") === 0,
            true,
            `empty id ${JSON.stringify(empty)} must yield a "BYOK · " fallback the catalog recognizes, got ${JSON.stringify(label)}`,
        );
    }
});

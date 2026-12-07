// Unit tests for the pure logic shipped in model-router/renderer/core-scoring.mjs
// (issue #567). The module exports the CORE_SCORE source fragment concatenated
// verbatim into the browser bundle; these tests evaluate that exact source in a
// node:vm sandbox (no DOM) and pin cost/speed scoring, the role playbook, its
// localization and the ranking algorithm. Each file builds its own sandbox.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_SCORE } from "../renderer/core-scoring.mjs";

function closeTo(actual, expected, msg) {
    assert.ok(Math.abs(actual - expected) < 1e-6, `${msg || ""}: expected ${expected}, got ${actual}`);
}

// The scoring fragment leans on a few helpers that live in the sibling fragments
// (core-format/core-state) of client-core.mjs; supply the minimum set here so
// the shipped source runs unmodified in isolation.
function makeSandbox(opts = {}) {
    const { uiLang = "es", models = [], benchRows = [] } = opts;
    const sandbox = {
        UI_LANG: uiLang,
        L: (es, en) => (sandbox.UI_LANG === "en" ? en : es),
        langRefreshers: [],
        activeModels: () => sandbox.__models,
        __models: models,
        benchRows,
    };
    createContext(sandbox);
    runInContext(CORE_SCORE, sandbox);
    return sandbox;
}

test("costScore: built-in tiers map to their curated scores", () => {
    const sb = makeSandbox();
    assert.equal(sb.costScore({ tier: "low" }), 100);
    assert.equal(sb.costScore({ tier: "byok" }), 100);
    assert.equal(sb.costScore({ tier: "medium" }), 60);
    assert.equal(sb.costScore({ tier: "high" }), 25);
    assert.equal(sb.costScore({ tier: "very_high" }), 5);
    // Unknown / missing tier falls back to the neutral 50.
    assert.equal(sb.costScore({ tier: "galactic" }), 50);
    assert.equal(sb.costScore({}), 50);
});

test("costScore: external models are priced from blendedCost, clamped to [0,100]", () => {
    const sb = makeSandbox();
    // No cost data at all -> neutral.
    assert.equal(sb.costScore({ external: true }), 50);
    assert.equal(sb.costScore({ external: true, blendedCost: "free" }), 50);
    closeTo(sb.costScore({ external: true, blendedCost: 0 }), 100);
    closeTo(sb.costScore({ external: true, blendedCost: 4 }), 50);
    closeTo(sb.costScore({ external: true, blendedCost: 8 }), 0);
    // Above the $8 ceiling clamps to 0 rather than going negative.
    closeTo(sb.costScore({ external: true, blendedCost: 100 }), 0);
});

test("costScore: a NaN blendedCost on an external model yields NaN (characterization)", () => {
    const sb = makeSandbox();
    // typeof NaN === "number", so it skips the neutral branch and the clamp
    // cannot rescue a NaN; pin the current behaviour so a fix is deliberate.
    assert.ok(Number.isNaN(sb.costScore({ external: true, blendedCost: NaN })));
});

test("speedScore: throughput maps to [0,100] with 200 tps as the 100 mark", () => {
    const sb = makeSandbox();
    closeTo(sb.speedScore({ speed: { outputTps: 200 } }), 100);
    closeTo(sb.speedScore({ speed: { outputTps: 100 } }), 50);
    closeTo(sb.speedScore({ speed: { outputTps: 50 } }), 25);
    // Clamped at both ends.
    closeTo(sb.speedScore({ speed: { outputTps: 500 } }), 100);
    closeTo(sb.speedScore({ speed: { outputTps: -100 } }), 0);
});

test("speedScore: missing or non-finite throughput returns null (unknown, not zero)", () => {
    const sb = makeSandbox();
    assert.equal(sb.speedScore({}), null);
    assert.equal(sb.speedScore({ speed: {} }), null);
    assert.equal(sb.speedScore({ speed: { outputTps: "fast" } }), null);
    assert.equal(sb.speedScore({ speed: { outputTps: Infinity } }), null);
    assert.equal(sb.speedScore({ speed: { outputTps: NaN } }), null);
});

test("ROLE_PLAYBOOK: six known roles whose weights sum to ~1 per role", () => {
    const sb = makeSandbox();
    // Cross-realm arrays have a different prototype; compare via join.
    const types = Array.from(sb.ROLE_PLAYBOOK, (p) => p.type).join(",");
    assert.equal(types, "explore,task,general-purpose,code-review,research,security-review");
    for (const playbook of sb.ROLE_PLAYBOOK) {
        const sum = playbook.weights.capability + playbook.weights.cost + playbook.weights.speed;
        assert.ok(Math.abs(sum - 1) < 1e-9, `${playbook.type} weights sum ${sum}`);
        assert.ok(Array.isArray(playbook.keys) && playbook.keys.length > 0, `${playbook.type} has keys`);
    }
});

test("refreshRolePlaybook: the playbook text follows UI_LANG", () => {
    const sb = makeSandbox({ uiLang: "es" });
    assert.equal(sb.ROLE_PLAYBOOK[0].what, "Busca y lee muchos archivos. Mucho volumen y poca profundidad.");
    sb.UI_LANG = "en";
    sb.refreshRolePlaybook();
    assert.equal(sb.ROLE_PLAYBOOK[0].what, "Searches and reads many files. High volume, low depth.");
    // The refresh hook was registered on load so a lang switch updates in place.
    assert.equal(sb.langRefreshers.length, 1);
    assert.equal(sb.langRefreshers[0], sb.refreshRolePlaybook);
});

test("rolePlaybook: a known type returns its shared playbook object", () => {
    const sb = makeSandbox();
    const task = sb.rolePlaybook("task");
    assert.equal(task.type, "task");
    assert.deepEqual(Array.from(task.keys), ["total", "agent"]);
    closeTo(task.weights.capability, 0.6);
    // Identity: the returned object is the same reference held in the table.
    assert.equal(task, sb.ROLE_PLAYBOOK[1]);
});

test("rolePlaybook: an unknown type gets a sensible custom-agent fallback", () => {
    const es = makeSandbox({ uiLang: "es" });
    const custom = es.rolePlaybook("my-helper");
    assert.equal(custom.type, "my-helper");
    assert.equal(custom.what, "Subagente personalizado.");
    assert.deepEqual(Array.from(custom.keys), ["total"]);
    closeTo(custom.weights.capability, 0.6);
    closeTo(custom.weights.cost, 0.3);
    closeTo(custom.weights.speed, 0.1);
    es.UI_LANG = "en";
    assert.equal(es.rolePlaybook("my-helper").what, "Custom subagent.");
});

test("mean: averages the finite values, falling back when there are none", () => {
    const sb = makeSandbox();
    closeTo(sb.mean([10, 20, 30], 0), 20);
    closeTo(sb.mean([], 5), 5);
    // Non-numeric / non-finite entries are ignored.
    closeTo(sb.mean([10, NaN, 20], 0), 15);
    closeTo(sb.mean(["a", null, undefined], 7), 7);
    closeTo(sb.mean([Infinity], 3), 3);
});

test("rankFor: normalizes each key against the widest set and orders by score", () => {
    const strong = { id: "strong", tier: "low", bench: { total: 100 }, speed: { outputTps: 200 } };
    const weak = { id: "weak", tier: "very_high", bench: { total: 0 }, speed: { outputTps: 0 } };
    const sb = makeSandbox({ models: [strong, weak], benchRows: [{ bench: { total: 0 } }, { bench: { total: 100 } }] });
    const ranked = sb.rankFor(sb.rolePlaybook("task"));
    assert.equal(ranked.length, 2);
    assert.equal(ranked[0].model.id, "strong");
    assert.equal(ranked[1].model.id, "weak");
    // strong: capability 100 (top of the scale), cost 100, speed 100 -> 100.
    closeTo(ranked[0].score, 100);
    // weak: capability 0, cost 5, speed 0 -> 1.5.
    closeTo(ranked[1].score, 1.5);
    assert.equal(ranked[0].estimated, false);
    assert.equal(ranked[0].speedEstimated, false);
});

test("rankFor: a model with no benchmark data is flagged estimated and scored on the fallback", () => {
    const measured = { id: "measured", tier: "low", bench: { total: 100 }, speed: { outputTps: 200 } };
    const unmeasured = { id: "unmeasured", tier: "low", speed: { outputTps: 100 } };
    const sb = makeSandbox({ models: [measured, unmeasured], benchRows: [] });
    const ranked = sb.rankFor(sb.rolePlaybook("task"));
    const unmeasuredRow = ranked.find((r) => r.model.id === "unmeasured");
    assert.equal(unmeasuredRow.estimated, true);
    // capabilityFallback = mean of the known capabilityRaw values (just the one measured model).
    closeTo(unmeasuredRow.capability, 100);
});

test("rankFor: a model without speed is flagged and its speed term uses the speed fallback", () => {
    // The fallback is the mean of the *known* speeds, so a third measured
    // model is needed to make the fallback distinguishable.
    const fast = { id: "fast", tier: "low", bench: { total: 100 }, speed: { outputTps: 200 } };
    const mid = { id: "mid", tier: "low", bench: { total: 50 }, speed: { outputTps: 100 } };
    const noSpeed = { id: "slow", tier: "low", bench: { total: 100 } };
    const sb = makeSandbox({ models: [fast, mid, noSpeed], benchRows: [{ bench: { total: 0 } }, { bench: { total: 100 } }] });
    const ranked = sb.rankFor(sb.rolePlaybook("task"));
    const noSpeedRow = ranked.find((r) => r.model.id === "slow");
    assert.equal(noSpeedRow.speed, null);
    assert.equal(noSpeedRow.speedEstimated, true);
    // speedFallback = mean(100, 50) = 75 for the speed-less model, so the
    // fully measured fast model (speed 100) still outranks it.
    const fastRow = ranked.find((r) => r.model.id === "fast");
    assert.ok(fastRow.score > noSpeedRow.score, `fast ${fastRow.score} should beat slow ${noSpeedRow.score}`);
});

test("rankFor: an empty model set produces an empty ranking without throwing", () => {
    const sb = makeSandbox({ models: [], benchRows: [] });
    assert.deepEqual(Array.from(sb.rankFor(sb.rolePlaybook("task"))), []);
});

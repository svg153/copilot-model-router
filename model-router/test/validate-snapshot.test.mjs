// Issue #400: unit tests for the models-enriched.json schema validator.
// One valid fixture plus one invalid fixture per violated rule, proving the
// refresh workflow gate actually rejects malformed snapshots.

import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { validateSnapshot, validateSnapshotFile } from "../../scripts/validate-snapshot.mjs";

function validDoc() {
    return {
        meta: {
            schema: 1,
            generatedAt: "2026-12-06T01:26:06.828Z",
            sources: [{ id: "modelsDev", url: "https://models.dev/api.json" }],
            licenses: {},
            notice: "Numeric facts only.",
            tables: ["leaderboard/coding.md"],
            counts: { models: 1, withVendor: 1, withCost: 1, withBenchmarks: 0, withSpeed: 0 },
        },
        models: {
            "test-model": {
                label: "Test Model",
                vendor: "TestVendor",
                family: "test-family",
                releaseDate: "2026-01-02",
                cost: { input: 1, output: 2, cacheRead: null, cacheWrite: 0.5 },
                blendedCost: 1.5,
                tier: "medium",
                reasoning: true,
                effortOptions: ["none", "high"],
                context: 100000,
                openWeights: false,
                speed: { tokensPerSec: 42 },
                latencyS: 1.2,
                avgTokens: null,
                costPer1kCny: null,
                outputPriceCny: null,
                bench: null,
                rank: null,
                rawBenchmarks: null,
                sources: ["models.dev"],
            },
        },
        aliases: { "test-alias": "test-model" },
    };
}

test("valid fixture passes with no violations", () => {
    assert.deepEqual(validateSnapshot(validDoc()), []);
});

test("the shipped models-enriched.json passes", () => {
    // Regression guard: the real snapshot must stay schema-clean.
    assert.deepEqual(validateSnapshotFile(fileURLToPath(new URL("../data/models-enriched.json", import.meta.url))), []);
});

test("rejects a non-object root", () => {
    assert.match(validateSnapshot([])[0], /root must be a JSON object/);
});

test("rejects a wrong meta.schema", () => {
    const doc = validDoc();
    doc.meta.schema = 2;
    const errors = validateSnapshot(doc);
    assert.ok(errors.some((e) => e.includes("meta.schema")));
});

test("rejects a non-ISO generatedAt", () => {
    const doc = validDoc();
    doc.meta.generatedAt = "last tuesday-ish";
    assert.ok(validateSnapshot(doc).some((e) => e.includes("meta.generatedAt")));
});

test("rejects non-https or credential-bearing source URLs", () => {
    const doc = validDoc();
    doc.meta.sources = [{ id: "bad", url: "http://models.dev/api.json" }];
    assert.ok(validateSnapshot(doc).some((e) => e.includes("https")));

    const cred = validDoc();
    cred.meta.sources = [{ id: "bad", url: "https://user:token@models.dev/api.json" }];
    assert.ok(validateSnapshot(cred).some((e) => e.includes("credentials")));
});

test("rejects non-numeric counts", () => {
    const doc = validDoc();
    doc.meta.counts.models = "279";
    assert.ok(validateSnapshot(doc).some((e) => e.includes("meta.counts.models")));
});

test("rejects counts.models that disagrees with the actual model count", () => {
    const doc = validDoc();
    doc.meta.counts.models = 3;
    assert.ok(validateSnapshot(doc).some((e) => e.includes("does not match the actual model count")));
});

test("rejects a missing label or vendor", () => {
    const doc = validDoc();
    delete doc.models["test-model"].label;
    doc.models["test-model"].vendor = "";
    const errors = validateSnapshot(doc);
    assert.ok(errors.some((e) => e.includes("label")));
    assert.ok(errors.some((e) => e.includes("vendor")));
});

test("rejects a non-numeric cost input", () => {
    const doc = validDoc();
    doc.models["test-model"].cost.input = "free";
    assert.ok(validateSnapshot(doc).some((e) => e.includes("cost.input")));
});

test("rejects an unknown tier", () => {
    const doc = validDoc();
    doc.models["test-model"].tier = "ultra";
    assert.ok(validateSnapshot(doc).some((e) => e.includes("tier")));
});

test("rejects empty or non-string sources array", () => {
    const doc = validDoc();
    doc.models["test-model"].sources = [];
    assert.ok(validateSnapshot(doc).some((e) => e.includes("sources")));
});

test("rejects credentials embedded in any model string", () => {
    const doc = validDoc();
    doc.models["test-model"].label = "see https://bot:secret@host/x";
    assert.ok(validateSnapshot(doc).some((e) => e.includes("credentials")));
});

test("rejects empty aliases", () => {
    const doc = validDoc();
    doc.aliases = { "": "test-model", "good": "" };
    const errors = validateSnapshot(doc);
    assert.ok(errors.some((e) => e.includes("aliases")));
});

test("rejects an alias whose target is not a model (issue #411)", () => {
    const doc = validDoc();
    doc.aliases = { "broken-alias": "does-not-exist" };
    const errors = validateSnapshot(doc);
    assert.ok(errors.some((e) => e === 'aliases["broken-alias"]: target "does-not-exist" not found in models'));
});

test("accepts an alias pointing at an existing model (issue #411)", () => {
    const doc = validDoc();
    doc.aliases = { "good-alias": "test-model" };
    assert.deepEqual(validateSnapshot(doc), []);
});

test("validateSnapshotFile reports unreadable paths instead of throwing", () => {
    const errors = validateSnapshotFile("does-not-exist.json");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /cannot read snapshot/);
});

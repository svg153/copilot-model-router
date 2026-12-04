import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyEnrichment, SNAPSHOT_FILE } from "../enrichment.mjs";
import { inferVendor } from "../vendor-hints.mjs";

// A hand-built index shaped exactly like buildIndex()'s output, so the family
// estimation logic is tested without depending on which models the current
// snapshot happens to measure.
function makeIndex(models) {
    const keys = Object.keys(models);
    return {
        models,
        aliases: {},
        keys,
        benchKeys: keys.filter((key) => models[key]?.bench && Object.keys(models[key].bench).length),
        generatedAt: null,
    };
}

test("a scored sibling variant supplies the estimate (prefix match)", () => {
    const index = makeIndex({
        deepseekv4flash0424: { label: "DeepSeek-V4-Flash-0424", vendor: "DeepSeek", bench: { total: 77 } },
    });
    const enriched = applyEnrichment({ id: "deepseek-v4-flash" }, index);
    assert.equal(enriched.benchEstimated, true);
    assert.equal(enriched.bench.total, 77);
    assert.match(enriched.benchNote, /Estimado a partir de DeepSeek-V4-Flash-0424/);
    assert.doesNotMatch(enriched.benchNote, /otra generaci/i);
});

test("an unmeasured model falls back to the same family of another generation", () => {
    const index = makeIndex({
        gpt6luna: { label: "gpt-6-luna", vendor: "OpenAI", bench: { total: 80, coding: 70 } },
    });
    // gpt-5.6-luna is nowhere in the sources; stripping version digits makes it
    // match gpt-6-luna, and the note has to say so plainly.
    const enriched = applyEnrichment({ id: "openai/gpt-5.6-luna" }, index);
    assert.equal(enriched.benchEstimated, true);
    assert.equal(enriched.bench.total, 80);
    assert.match(enriched.benchNote, /otra generación/);
});

test("cross-generation guessing needs a real family name, not a bare prefix", () => {
    const index = makeIndex({
        gpt6luna: { label: "gpt-6-luna", vendor: "OpenAI", bench: { total: 80 } },
    });
    // "gpt-5.6" strips to "gpt": too broad to attribute to any single family.
    const enriched = applyEnrichment({ id: "openai/gpt-5.6" }, index);
    assert.equal(enriched.bench, null);
    assert.equal(enriched.benchEstimated, false);
});

test("a directly measured model never takes the estimate path", () => {
    const index = makeIndex({
        gpt6luna: { label: "gpt-6-luna", vendor: "OpenAI", bench: { total: 80 } },
        gpt56luna: { label: "GPT-5.6 Luna", vendor: "OpenAI", bench: { total: 74 } },
    });
    const enriched = applyEnrichment({ id: "openai/gpt-5.6-luna" }, index);
    assert.equal(enriched.bench.total, 74);
    assert.equal(enriched.benchEstimated, false);
    assert.equal(enriched.benchNote, null);
});

// Vendor-hint regressions (issue #60): the old substring matcher resolved
// "dolphin" and "domain" to Microsoft because they contain "phi"/"mai".
// Segment-prefix matching only inspects the first segment of each part.
test("vendor hints reject substring false positives", () => {
    assert.equal(inferVendor("dolphin-7b"), null);
    assert.equal(inferVendor("domain-llm"), null);
    assert.equal(inferVendor("openai/gpt-5.6-luna"), "OpenAI"); // BYOK prefix stripped
});

test("vendor hints keep working for known families", () => {
    assert.equal(inferVendor("mai-code-2"), "Microsoft");
    // Issue #61 — hydrafusion resolves to the manufacturer, not the platform.
    assert.equal(inferVendor("hydrafusion-max"), "Microsoft");
    assert.equal(inferVendor("hydrafusion"), "Microsoft");
    assert.equal(inferVendor("claude-sonnet-5"), "Anthropic");
    assert.equal(inferVendor("gpt-5.6-luna"), "OpenAI");
    assert.equal(inferVendor("qwen3.6"), "Alibaba");
});

// Issue #62 — runtime-only ids absent from every upstream source are covered
// by CURATED_OVERRIDES in the snapshot build. They must resolve their vendor
// from the snapshot (vendorSource "snapshot"), never fall back to the name
// heuristic, and never carry invented numbers.
test("curated snapshot entries resolve vendorSource without heuristic fallback", () => {
    const snapshot = JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8"));
    const index = makeIndex(snapshot.models);
    index.aliases = snapshot.aliases || {};

    const curatedIds = [
        ["mai-code-1.1-flash", "Microsoft", false], // now carried by models.dev upstream
        ["mai-code-2", "Microsoft", false], // now carried by models.dev upstream
        ["hydrafusion", "Microsoft", true],
        ["hydrafusion-max", "Microsoft", true],
        ["hy4-flash", "Tencent", true],
        ["qwen3.6", "Alibaba", true],
        ["gemma4", "Google", true],
    ];
    for (const [id, vendor, curated] of curatedIds) {
        const enriched = applyEnrichment({ id }, index);
        assert.equal(enriched.vendorSource, "snapshot", `${id} must resolve from the snapshot`);
        assert.equal(enriched.vendor, vendor, `${id} vendor`);
        assert.equal(enriched.curated, curated, `${id} curated flag`);
        if (curated) {
            // The curated entry itself must never invent numbers; any score
            // shown comes from the labeled family-estimate path, if at all.
            const entry = snapshot.models[enriched.key];
            assert.equal(entry.bench, null, `${id} entry must not invent benchmarks`);
            assert.equal(entry.cost, null, `${id} entry must not invent prices`);
            assert.equal(entry.context, null, `${id} entry must not invent context`);
            assert.ok(
                enriched.bench === null || enriched.benchEstimated === true,
                `${id} scores must come from the family estimate, never the curated entry`,
            );
        }
    }

    // hy4 was already in the snapshot from an upstream source: still exact,
    // still snapshot-sourced, and not curated.
    const hy4 = applyEnrichment({ id: "hy4" }, index);
    assert.equal(hy4.vendorSource, "snapshot");
    assert.equal(hy4.vendor, "Tencent");
    assert.equal(hy4.curated, false);
});

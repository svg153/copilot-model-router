import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { applyEnrichment, SNAPSHOT_FILE } from "../enrichment.mjs";
import { inferVendor, VENDOR_HINTS } from "../vendor-hints.mjs";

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

// Issue #64 — exhaustive regression table: every hint in VENDOR_HINTS must
// resolve to its declared vendor, both bare and behind a BYOK prefix. A hint
// edit that breaks resolution fails here instead of silently mislabelling a
// manufacturer in the panel.
test("every VENDOR_HINTS entry resolves to its vendor (exhaustive table)", () => {
    assert.ok(VENDOR_HINTS.length > 0, "hint table must not be empty");
    const seen = new Set();
    for (const [hint, vendor] of VENDOR_HINTS) {
        assert.ok(typeof hint === "string" && hint.length > 0, `invalid hint: ${hint}`);
        assert.ok(typeof vendor === "string" && vendor.length > 0, `invalid vendor for hint ${hint}`);
        assert.ok(!seen.has(hint), `duplicate hint in table: ${hint}`);
        seen.add(hint);
        assert.equal(inferVendor(`${hint}-probe`), vendor, `hint ${hint} bare`);
        assert.equal(inferVendor(`byok-provider/${hint}-probe`), vendor, `hint ${hint} behind BYOK prefix`);
    }
});

test("the hint table still carries the issue #60/#61 fixes", () => {
    const byHint = new Map(VENDOR_HINTS);
    assert.equal(byHint.get("hydrafusion"), "Microsoft", "hydrafusion is a manufacturer hint, not a platform");
    assert.equal(byHint.get("mai"), "Microsoft");
    assert.equal(byHint.get("phi"), "Microsoft");
});

// Issue #64 — false positives: hints only match as a *prefix of a segment*,
// so ids where the hint letters appear inside another word must resolve to
// null, never to a guessed manufacturer.
test("segment-prefix matching rejects hints buried inside other words", () => {
    assert.equal(inferVendor("dolphin-3.1"), null); // "phi" inside "dolphin"
    assert.equal(inferVendor("domain-expert"), null); // "mai" inside "domain"
    assert.equal(inferVendor("footstep-llm"), null); // "step" inside "footstep"
    assert.equal(inferVendor("nextstep-model"), null); // "step" inside "nextstep"
    assert.equal(inferVendor("reseed-1"), null); // "seed" inside "reseed"
    assert.equal(inferVendor("deepseed-x"), null); // "seed" inside "deepseed"
    assert.equal(inferVendor("upgrade-plan"), null); // "grade" is not a hint
    assert.equal(inferVendor("unknown-model"), null); // truly unknown family
    assert.equal(inferVendor(""), null);
    assert.equal(inferVendor(null), null);
});

// Issue #64 — curated ids from #62 must also resolve at the hint level, so
// the vendor is right even before the snapshot is consulted.
test("curated ids resolve their vendor from hints alone", () => {
    assert.equal(inferVendor("mai-code"), "Microsoft");
    assert.equal(inferVendor("mai-code-2"), "Microsoft");
    assert.equal(inferVendor("hydrafusion"), "Microsoft");
    assert.equal(inferVendor("hydrafusion-max"), "Microsoft");
    assert.equal(inferVendor("hy4"), "Tencent");
    assert.equal(inferVendor("hy4-flash"), "Tencent");
    assert.equal(inferVendor("qwen3.6"), "Alibaba");
    assert.equal(inferVendor("gemma4"), "Google");
});

// Issue #64 — positive family cases that guard against future hint edits.
test("known families keep resolving across naming variants", () => {
    assert.equal(inferVendor("claude-opus-4.6"), "Anthropic");
    assert.equal(inferVendor("gemini-3-pro"), "Google");
    assert.equal(inferVendor("grok-4.7"), "xAI");
    assert.equal(inferVendor("deepseek-v4-flash"), "DeepSeek");
    assert.equal(inferVendor("glm-5.3"), "Z.ai");
    assert.equal(inferVendor("kimi-k3"), "Moonshot AI");
    assert.equal(inferVendor("step-3.5"), "StepFun");
    assert.equal(inferVendor("seed-4"), "ByteDance");
    assert.equal(inferVendor("doubao-2.0"), "ByteDance");
    assert.equal(inferVendor("mistral-large"), "Mistral");
    assert.equal(inferVendor("ernie-5.0"), "Baidu");
    assert.equal(inferVendor("hunyuan-turbos"), "Tencent");
    assert.equal(inferVendor("longcat-2"), "Meituan");
    assert.equal(inferVendor("nemotron-4"), "NVIDIA");
    assert.equal(inferVendor("jamba-large"), "AI21");
    assert.equal(inferVendor("sonar-large"), "Perplexity");
    assert.equal(inferVendor("command-a"), "Cohere");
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

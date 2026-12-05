import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
    applyEnrichment,
    fetchVerifiedSnapshot,
    loadEnrichment,
    resetEnrichmentCache,
    SNAPSHOT_FILE,
    SNAPSHOT_MANIFEST_KEY,
} from "../enrichment.mjs";
import { inferVendor, VENDOR_HINTS } from "../vendor-hints.mjs";

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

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

// Issue #85 — short hints (≤3 chars, plus the ambiguous "nova") must respect
// a word boundary inside the segment: the segment has to be exactly the hint
// or hint + digits only ("phi3", "gpt4"). Longer foreign words that merely
// start with the hint letters ("phind", "maithria", "novuslm") resolve to
// null, never to a guessed manufacturer. "o1"–"o9" and "hy1"–"hy9" require an
// exact segment so they never extend to "o10"/"hy10".
test("Issue #85: short hints do not collide with foreign ids", () => {
    // "mai" must not capture ids that merely start with those letters
    assert.equal(inferVendor("maithria-7b"), null);
    assert.equal(inferVendor("mailroom-ai"), null);
    // "phi" must not capture "phind"/"philosophy" ids
    assert.equal(inferVendor("phind-7b"), null);
    assert.equal(inferVendor("philosopher-7b"), null);
    // "nova" must not capture "novus"/"novallama" ids
    assert.equal(inferVendor("novuslm-8b"), null);
    assert.equal(inferVendor("novallama-8b"), null);
    // "o1"–"o9" and "hy1"–"hy9" stay exact: no two-digit extensions
    assert.equal(inferVendor("o10-preview"), null);
    assert.equal(inferVendor("hy10"), null);
    // genuine short-hint matches keep working (bare segment or hint + digits)
    assert.equal(inferVendor("mai-code-2-flash"), "Microsoft");
    assert.equal(inferVendor("phi3"), "Microsoft");
    assert.equal(inferVendor("phi-3.5"), "Microsoft");
    assert.equal(inferVendor("gpt4"), "OpenAI");
    assert.equal(inferVendor("o3-mini"), "OpenAI");
    assert.equal(inferVendor("hy4-flash"), "Tencent");
    assert.equal(inferVendor("glm4"), "Z.ai");
    assert.equal(inferVendor("nova-pro"), "Amazon");
    assert.equal(inferVendor("amazon.nova-lite"), "Amazon");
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
        ["mai-code-1.1-flash", "Microsoft", true], // dropped from models.dev upstream again (2026-12-05 refresh, 279 models)
        ["mai-code-2", "Microsoft", true], // dropped from models.dev upstream again (2026-12-05 refresh, 279 models)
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


// ---------------------------------------------------------------------------
// Issue #218 - runtime integrity verification of the enrichment snapshot.
// SNAPSHOT_URL points at the mutable main branch, so a remote snapshot is only
// trusted when its bytes match the SHA declared by the integrity manifest that
// refresh-data.yml regenerates in the same reviewed PR. On mismatch, timeout or
// any fetch error the remote is rejected and the caller falls back to cache.
// ---------------------------------------------------------------------------

// Swaps globalThis.fetch for a URL router and restores it after the body runs.
async function withFetchMock(routes, body) {
    const original = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
        const handler = routes[String(url)];
        if (!handler) throw new Error("unexpected fetch: " + url);
        return handler(url, opts);
    };
    try {
        return await body();
    } finally {
        globalThis.fetch = original;
    }
}

const jsonResponse = (payloadText) => ({
    ok: true,
    text: async () => payloadText,
});

function manifestDeclaring(sha) {
    return JSON.stringify({
        schema: 1,
        algorithm: 'sha256',
        artifacts: { [SNAPSHOT_MANIFEST_KEY]: { sha256: sha, bytes: 1 } },
    });
}

const SNAP_URL = 'https://example.invalid/snapshot.json';
const MANI_URL = 'https://example.invalid/manifest.json';

test('#218 happy path: remote snapshot matching the manifest SHA is accepted', async () => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label: 'GPT-6 Luna' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(snapshotText))),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.ok(result, 'a verified snapshot must be returned');
    assert.equal(result.models.gpt6luna.label, 'GPT-6 Luna');
});

test('#218 SHA mismatch: altered remote is rejected (caller falls back to cache)', async () => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { evil: { label: 'tampered' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    const routes = {
        // Manifest declares a digest for different bytes than what is served.
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(result, null, 'a snapshot that does not match the manifest must be dropped');
});

test('#218 fetch timeout/error rejects the remote', async () => {
    const routes = {
        [MANI_URL]: () => {
            throw new Error('AbortError: timeout');
        },
        [SNAP_URL]: () => jsonResponse('{}'),
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(result, null);
});

test('#218 manifest without a digest for the snapshot rejects the remote', async () => {
    const snapshot = { meta: {}, models: { x: {} } };
    const snapshotText = JSON.stringify(snapshot);
    const routes = {
        [MANI_URL]: () => jsonResponse(JSON.stringify({ schema: 1, artifacts: {} })),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(result, null);
});

test('#218 loadEnrichment keeps the cached snapshot when the remote fails the SHA check', async () => {
    resetEnrichmentCache();
    const bundled = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'));
    const tampered = { meta: { generatedAt: '2999-01-01T00:00:00.000Z' }, models: { evil: { label: 'tampered' } } };
    const tamperedText = JSON.stringify(tampered) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => jsonResponse(tamperedText),
    };
    const enrichment = await withFetchMock(routes, () =>
        loadEnrichment({ force: true, snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(enrichment.integrity, 'fallback');
    assert.ok(enrichment.index.models, 'the fallback snapshot must still carry a usable index');
    assert.equal(enrichment.index.models.evil, undefined, 'the tampered model must not leak into the index');
    assert.equal(Object.keys(enrichment.index.models).length, Object.keys(bundled.models).length);
    resetEnrichmentCache();
});

test('#218 loadEnrichment uses the remote when the SHA verifies', async () => {
    resetEnrichmentCache();
    const remote = {
        meta: { generatedAt: new Date(Date.now() + 60_000).toISOString() },
        models: { futuremodel: { label: 'Future Model', vendor: 'TestCo' } },
    };
    const remoteText = JSON.stringify(remote) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(remoteText))),
        [SNAP_URL]: () => jsonResponse(remoteText),
    };
    const enrichment = await withFetchMock(routes, () =>
        loadEnrichment({ force: true, snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(enrichment.integrity, 'verified');
    assert.equal(enrichment.source, 'downloaded');
    assert.equal(enrichment.index.models.futuremodel.label, 'Future Model');
    resetEnrichmentCache();
});

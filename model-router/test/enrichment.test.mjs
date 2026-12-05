import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
    applyEnrichment,
    fetchVerifiedSnapshot,
    loadEnrichment,
    readPinnedManifestSha,
    resetEnrichmentCache,
    FALLBACK_REASONS,
    SNAPSHOT_FILE,
    SNAPSHOT_MANIFEST_KEY,
    SNAPSHOT_FETCH_TIMEOUT_MS,
    SNAPSHOT_PAIR_DEADLINE_MS,
    SNAPSHOT_TTL_MS,
    SNAPSHOT_FETCH_RETRIES,
    SNAPSHOT_BACKOFF_BASE_MS,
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
    const maniText = manifestDeclaring(sha256Hex(remoteText));
    const routes = {
        [MANI_URL]: () => jsonResponse(maniText),
        [SNAP_URL]: () => jsonResponse(remoteText),
    };
    const enrichment = await withFetchMock(routes, () =>
        loadEnrichment({ force: true, snapshotUrl: SNAP_URL, manifestUrl: MANI_URL, manifestPin: sha256Hex(maniText) }),
    );
    assert.equal(enrichment.integrity, 'verified');
    assert.equal(enrichment.source, 'downloaded');
    assert.equal(enrichment.index.models.futuremodel.label, 'Future Model');
    resetEnrichmentCache();
});


// ---------------------------------------------------------------------------
// Issue #277 - break the snapshot+manifest TOFU pair with a pinned reference.
// The manifest is served over the same mutable main channel as the snapshot, so
// #218 alone lets an attacker who controls main rewrite BOTH sides of the check.
// build-data.mjs now embeds the manifest's own SHA-256 in the package; the runtime
// requires the fetched manifest to hash to that pin before trusting its snapshot
// digest. A self-consistent but unpinned pair is rejected; the degraded path (no
// pin, or a pin mismatch) keeps the bundled snapshot and never crashes.
// ---------------------------------------------------------------------------

test('#277 pinned match accepted: a manifest hashing to the pin is trusted', async () => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label: 'GPT-6 Luna' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    const maniText = manifestDeclaring(sha256Hex(snapshotText));
    const routes = {
        [MANI_URL]: () => jsonResponse(maniText),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL, manifestPin: sha256Hex(maniText) }),
    );
    assert.ok(result, 'a manifest matching the pin must be accepted');
    assert.equal(result.models.gpt6luna.label, 'GPT-6 Luna');
});

test('#277 pinned mismatch rejected: a rewritten manifest+snapshot pair is dropped', async () => {
    // A full pair an attacker who controls main could serve after #218: the
    // manifest correctly declares the served snapshot, so the old check would pass.
    // The pin is the one from the reviewed package, so the rewritten manifest is
    // rejected even though it is internally consistent.
    const snapshot = { meta: { generatedAt: '2999-01-01T00:00:00.000Z' }, models: { evil: { label: 'tampered' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    const maniText = manifestDeclaring(sha256Hex(snapshotText));
    const routes = {
        [MANI_URL]: () => jsonResponse(maniText),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL, manifestPin: 'f'.repeat(64) }),
    );
    assert.equal(result, null, 'a manifest that does not hash to the pin must be dropped');
});

test('#277 no pin supplied preserves the #218 behavior', async () => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label: 'GPT-6 Luna' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(snapshotText))),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.ok(result, 'without a pin the snapshot/manifest check alone still decides');
});

test('#277 readPinnedManifestSha reads the bundled pin and rejects malformed ones', async () => {
    const sha = await readPinnedManifestSha();
    assert.match(sha ?? '', /^[0-9a-f]{64}$/, 'the bundled package must ship a valid manifest pin');
    assert.equal(await readPinnedManifestSha('model-router/data/does-not-exist.json'), null);
    const bad = join(tmpdir(), 'bad-manifest-pin.json');
    writeFileSync(bad, JSON.stringify({ schema: 1, sha256: 'not-a-digest' }) + '\n', 'utf8');
    assert.equal(await readPinnedManifestSha(bad), null, 'a non-64-hex pin is treated as absent');
});

test('#277 loadEnrichment degrades to the bundled snapshot when the pin mismatches', async () => {
    resetEnrichmentCache();
    const bundled = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'));
    // Internally consistent pair, but its manifest will not hash to the real bundled
    // pin that loadEnrichment reads from the package (manifestPin left undefined).
    const remote = { meta: { generatedAt: new Date(Date.now() + 60_000).toISOString() }, models: { evil: { label: 'tampered' } } };
    const remoteText = JSON.stringify(remote) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(remoteText))),
        [SNAP_URL]: () => jsonResponse(remoteText),
    };
    const enrichment = await withFetchMock(routes, () =>
        loadEnrichment({ force: true, snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(enrichment.integrity, 'fallback');
    assert.ok(enrichment.index.models, 'the degraded path still serves a usable index');
    assert.equal(enrichment.index.models.evil, undefined, 'the unpinned model must not leak into the index');
    assert.equal(Object.keys(enrichment.index.models).length, Object.keys(bundled.models).length);
    resetEnrichmentCache();
});


// ---------------------------------------------------------------------------
// Issue #234 - the manifest and the snapshot are fetched concurrently, each with
// its own timeout and the pair behind a shared deadline. The verification
// semantics of #218 must hold: anything unverified means the caller falls back.
// ---------------------------------------------------------------------------

// Fetch handler that resolves with `payloadText` after `ms` milliseconds (Infinity:
// only the abort signal can settle it) and rejects when the request's signal
// aborts, which is how a real aborted fetch behaves.
//
// The handle it waits on is deliberately ref'd: node:test on Node 20/22 fails a
// pending test as soon as the event loop has no ref'd resource left to wait for
// ("Promise resolution is still pending but the event loop has already resolved"),
// so a mock that settles on an abort or after a delay keeps the loop alive itself
// instead of relying on the code under test to do it.
function delayedFetch(payloadText, ms) {
    return (url, opts) =>
        new Promise((resolve, reject) => {
            const aborted = () =>
                Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
            let timer = null;
            const keepAlive = setInterval(() => {}, 50);
            const settle = (fn, arg) => {
                clearInterval(keepAlive);
                if (timer !== null) clearTimeout(timer);
                fn(arg);
            };
            const signal = opts && opts.signal;
            if (signal) {
                signal.addEventListener('abort', () => settle(reject, aborted()), { once: true });
                if (signal.aborted) {
                    settle(reject, aborted());
                    return;
                }
            }
            if (Number.isFinite(ms)) {
                timer = setTimeout(() => settle(resolve, jsonResponse(payloadText)), ms);
            }
        });
}

// Wraps delayedFetch to record how many requests were in flight at once, so the
// concurrency claim is asserted structurally and not only through wall clock.
function concurrent(delayMs, payloadText, tracker) {
    return async (url, opts) => {
        tracker.urls.push(String(url));
        tracker.active += 1;
        tracker.peak = Math.max(tracker.peak, tracker.active);
        try {
            return await delayedFetch(payloadText, delayMs)(url, opts);
        } finally {
            tracker.active -= 1;
        }
    };
}

const newTracker = () => ({ urls: [], active: 0, peak: 0 });

const verifiedPair = (snapshotText, delayMs, tracker) => ({
    [MANI_URL]: concurrent(delayMs, manifestDeclaring(sha256Hex(snapshotText)), tracker),
    [SNAP_URL]: concurrent(delayMs, snapshotText, tracker),
});

test('#234 the pair is fetched concurrently: total time is ~max, not ~sum', async () => {
    const DELAY_MS = 150;
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label: 'GPT-6 Luna' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    const tracker = newTracker();
    const started = Date.now();
    const result = await withFetchMock(verifiedPair(snapshotText, DELAY_MS, tracker), () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    const elapsed = Date.now() - started;

    assert.ok(result, 'the concurrent pair must still return the verified snapshot');
    assert.equal(result.models.gpt6luna.label, 'GPT-6 Luna');
    assert.deepEqual([...tracker.urls].sort(), [MANI_URL, SNAP_URL].sort(), 'both URLs are requested');
    assert.equal(tracker.peak, 2, 'both requests must be in flight at the same time');
    // Sequential would cost at least 2 * DELAY_MS; leave slack for CI scheduling.
    assert.ok(elapsed < DELAY_MS * 2, `pair took ${elapsed}ms, expected < ${DELAY_MS * 2}ms`);
});

test('#234 an unverified manifest alongside a good snapshot still falls back', async () => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label: 'GPT-6 Luna' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    let snapshotRequested = 0;
    const routes = {
        [MANI_URL]: () => {
            throw new Error('AbortError: timeout');
        },
        [SNAP_URL]: async (url, opts) => {
            snapshotRequested += 1;
            return delayedFetch(snapshotText, 50)(url, opts);
        },
    };
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(result, null, 'an unverifiable manifest must reject the remote snapshot');
    assert.equal(snapshotRequested, 1, 'the snapshot is issued in parallel, not after the manifest');
});

test('#234 a failed snapshot alongside a good manifest falls back to the cached copy', async () => {
    resetEnrichmentCache();
    const bundled = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'));
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => {
            throw new Error('AbortError: timeout');
        },
    };
    const enrichment = await withFetchMock(routes, () =>
        loadEnrichment({ force: true, snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.equal(enrichment.integrity, 'fallback');
    assert.equal(Object.keys(enrichment.index.models).length, Object.keys(bundled.models).length);
    resetEnrichmentCache();
});

test('#234 the shared deadline cuts the pair off before the per-fetch timeouts add up', async () => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label: 'GPT-6 Luna' } } };
    const snapshotText = JSON.stringify(snapshot) + '\n';
    const tracker = newTracker();
    const routes = {
        // Neither response ever arrives on its own: only the deadline settles them.
        [MANI_URL]: concurrent(Infinity, manifestDeclaring(sha256Hex(snapshotText)), tracker),
        [SNAP_URL]: concurrent(Infinity, snapshotText, tracker),
    };
    const started = Date.now();
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({
            snapshotUrl: SNAP_URL,
            manifestUrl: MANI_URL,
            timeoutMs: 30_000,
            deadlineMs: 150,
        }),
    );
    const elapsed = Date.now() - started;
    assert.equal(result, null, 'an expired shared deadline must reject the remote');
    assert.ok(elapsed < 1_000, `pair took ${elapsed}ms; the deadline, not the timeouts, must have ended it`);
});

test('#234 each request keeps its own timeout inside the shared deadline', async () => {
    const routes = {
        [MANI_URL]: delayedFetch(manifestDeclaring('0'.repeat(64)), Infinity),
        [SNAP_URL]: delayedFetch('{}', Infinity),
    };
    const started = Date.now();
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL, timeoutMs: 150, deadlineMs: 30_000 }),
    );
    const elapsed = Date.now() - started;
    assert.equal(result, null);
    assert.ok(elapsed < 1_000, `pair took ${elapsed}ms; the per-request timeout must still fire`);
});

test('#234 the shipped deadline bounds the pair below the old sequential worst case', () => {
    assert.ok(SNAPSHOT_PAIR_DEADLINE_MS > 0, 'there must be a shared deadline');
    assert.ok(
        SNAPSHOT_PAIR_DEADLINE_MS <= SNAPSHOT_FETCH_TIMEOUT_MS * 2,
        'the pair budget must not exceed what the two sequential fetches used to cost',
    );
});

test('#234 loadEnrichment reports fallback when the shared deadline expires', async () => {
    resetEnrichmentCache();
    const bundled = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'));
    const tracker = newTracker();
    const routes = {
        [MANI_URL]: concurrent(Infinity, '{}', tracker),
        [SNAP_URL]: concurrent(Infinity, '{}', tracker),
    };
    const enrichment = await withFetchMock(routes, () =>
        loadEnrichment({
            force: true,
            snapshotUrl: SNAP_URL,
            manifestUrl: MANI_URL,
            timeoutMs: 30_000,
            deadlineMs: 150,
        }),
    );
    assert.equal(enrichment.integrity, 'fallback');
    assert.equal(enrichment.source, 'bundled');
    assert.equal(Object.keys(enrichment.index.models).length, Object.keys(bundled.models).length);
    resetEnrichmentCache();
});


// ---------------------------------------------------------------------------
// Issue #292 - the fallback transition is loud and inspectable.
// Every rejection in fetchVerifiedSnapshot used to be a bare `return null`, so a
// catalog that stopped refreshing looked identical to a healthy one. Now the
// transition logs one warning naming the cause, reports it to the host hook, and
// loadEnrichment exposes snapshotInfo (source, integrity, digest, age) so /catalog
// can say which snapshot the panel is showing. The happy path stays silent.
// ---------------------------------------------------------------------------

// Captures console.warn instead of letting it reach the test output, and returns
// the lines it saw so a test can assert on the warning itself.
async function capturingWarnings(body) {
    const original = console.warn;
    const lines = [];
    console.warn = (...args) => {
        lines.push(args.join(' '));
    };
    try {
        const result = await body();
        return { result, lines };
    } finally {
        console.warn = original;
    }
}

test('#292 a digest mismatch names the manifest check as the fallback reason', async () => {
    const snapshotText = JSON.stringify({ meta: {}, models: { evil: { label: 'tampered' } } }) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const reasons = [];
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({
            snapshotUrl: SNAP_URL,
            manifestUrl: MANI_URL,
            onFallback: (info) => reasons.push(info.reason),
        }),
    );
    assert.equal(result, null, 'the rejection contract is unchanged');
    assert.deepEqual(reasons, [FALLBACK_REASONS.SNAPSHOT_DIGEST_MISMATCH]);
});

test('#292 a rewritten manifest is named by the pin check, not by the digest check', async () => {
    const snapshotText = JSON.stringify({ meta: {}, models: { x: {} } }) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(snapshotText))),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const reasons = [];
    await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({
            snapshotUrl: SNAP_URL,
            manifestUrl: MANI_URL,
            manifestPin: 'f'.repeat(64),
            onFallback: (info) => reasons.push(info.reason),
        }),
    );
    assert.deepEqual(reasons, [FALLBACK_REASONS.MANIFEST_PIN_MISMATCH]);
});

test('#292 each earlier rejection names its own cause', async () => {
    const snapshotText = JSON.stringify({ meta: {}, models: { x: {} } });
    const cases = [
        {
            // Both requests fail: the pair, not one artifact, is the problem.
            routes: {
                [MANI_URL]: () => { throw new Error('offline'); },
                [SNAP_URL]: () => { throw new Error('offline'); },
            },
            reason: FALLBACK_REASONS.PAIR_FETCH_FAILED,
        },
        {
            routes: {
                [MANI_URL]: () => { throw new Error('offline'); },
                [SNAP_URL]: () => jsonResponse(snapshotText),
            },
            reason: FALLBACK_REASONS.MANIFEST_FETCH_FAILED,
        },
        {
            routes: {
                [MANI_URL]: () => jsonResponse('{not json'),
                [SNAP_URL]: () => jsonResponse(snapshotText),
            },
            reason: FALLBACK_REASONS.MANIFEST_UNPARSEABLE,
        },
        {
            routes: {
                [MANI_URL]: () => jsonResponse(JSON.stringify({ schema: 1, artifacts: {} })),
                [SNAP_URL]: () => jsonResponse(snapshotText),
            },
            reason: FALLBACK_REASONS.MANIFEST_MISSING_DIGEST,
        },
        {
            routes: {
                [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(snapshotText))),
                [SNAP_URL]: () => { throw new Error('timeout'); },
            },
            reason: FALLBACK_REASONS.SNAPSHOT_FETCH_FAILED,
        },
        {
            // The digest has to match or the earlier check reports instead of the parse.
            routes: {
                [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex('{not json'))),
                [SNAP_URL]: () => jsonResponse('{not json'),
            },
            reason: FALLBACK_REASONS.SNAPSHOT_UNPARSEABLE,
        },
    ];
    for (const { routes, reason } of cases) {
        const reasons = [];
        const result = await withFetchMock(routes, () =>
            fetchVerifiedSnapshot({
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                onFallback: (info) => reasons.push(info.reason),
            }),
        );
        assert.equal(result, null, reason);
        assert.deepEqual(reasons, [reason]);
    }
});

test('#292 the fallback transition logs exactly one warning naming the cause', async () => {
    resetEnrichmentCache();
    const snapshotText = JSON.stringify({ meta: { generatedAt: '2999-01-01T00:00:00.000Z' }, models: { evil: {} } }) + '\n';
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const hostEvents = [];
    const { result: enrichment, lines } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: null,
                onFallback: (info) => hostEvents.push(info),
            }),
        ),
    );
    assert.equal(lines.length, 1, 'one refresh attempt that degraded must log one warning');
    assert.match(lines[0], /^\[model-router\] Falling back to existing catalog \(/);
    assert.match(lines[0], /digest did not match the manifest/);
    assert.equal(hostEvents.length, 1, 'the host hook sees the same single event');
    assert.equal(hostEvents[0].reason, enrichment.fallbackReason);
    assert.equal(hostEvents[0].message, lines[0]);
    assert.equal(enrichment.integrity, 'fallback');
    resetEnrichmentCache();
});

test('#292 the happy path logs nothing', async () => {
    resetEnrichmentCache();
    const remote = {
        meta: { generatedAt: new Date(Date.now() + 60_000).toISOString() },
        models: { futuremodel: { label: 'Future Model' } },
    };
    const remoteText = JSON.stringify(remote) + '\n';
    const maniText = manifestDeclaring(sha256Hex(remoteText));
    const routes = {
        [MANI_URL]: () => jsonResponse(maniText),
        [SNAP_URL]: () => jsonResponse(remoteText),
    };
    const hostEvents = [];
    const { result: enrichment, lines } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: sha256Hex(maniText),
                onFallback: (info) => hostEvents.push(info),
            }),
        ),
    );
    assert.equal(lines.length, 0, 'a verified refresh must stay silent');
    assert.deepEqual(hostEvents, []);
    assert.equal(enrichment.integrity, 'verified');
    assert.equal(enrichment.fallbackReason, null);
    resetEnrichmentCache();
});

test('#292 a snapshotInfo digest is the hash of the bundled bytes in use', async () => {
    resetEnrichmentCache();
    const text = readFileSync(SNAPSHOT_FILE, 'utf8');
    const bundled = JSON.parse(text);
    // Whether the bundled copy is inside the TTL depends on when the snapshot was last
    // regenerated, so the endpoints are served the real committed bytes: either no fetch
    // happens at all, or the refresh verifies to that very digest. Neither may warn.
    const manifestText = readFileSync(join(SNAPSHOT_FILE, '..', 'manifest.json'), 'utf8');
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestText),
        [SNAP_URL]: () => jsonResponse(text),
    };
    const { result: enrichment, lines } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL, manifestPin: null }),
        ),
    );
    assert.equal(lines.length, 0, 'a usable local copy must not warn');
    assert.equal(enrichment.source, 'bundled');
    assert.equal(enrichment.fallbackReason, null);
    const info = enrichment.snapshotInfo;
    assert.equal(info.source, 'bundled');
    assert.equal(info.fallbackReason, null);
    assert.equal(info.sha256, sha256Hex(text), 'the reported digest must match the file bytes');
    assert.equal(info.bytes, Buffer.byteLength(text));
    assert.equal(info.generatedAt, bundled.meta.generatedAt);
    assert.ok(info.ageMs >= 0, 'the age must be a real duration');
    assert.equal(info.ttlMs, SNAPSHOT_TTL_MS);
    assert.equal(info.expired, info.ageMs > SNAPSHOT_TTL_MS);
    resetEnrichmentCache();
});

test('#292 a verified remote reports the digest it was accepted on', async () => {
    resetEnrichmentCache();
    const remote = {
        meta: { generatedAt: new Date(Date.now() + 60_000).toISOString() },
        models: { futuremodel: { label: 'Future Model' } },
    };
    const remoteText = JSON.stringify(remote) + '\n';
    const expected = sha256Hex(remoteText);
    const maniText = manifestDeclaring(expected);
    const routes = {
        [MANI_URL]: () => jsonResponse(maniText),
        [SNAP_URL]: () => jsonResponse(remoteText),
    };
    const { result: enrichment } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: sha256Hex(maniText),
            }),
        ),
    );
    assert.equal(enrichment.source, 'downloaded');
    assert.equal(enrichment.snapshotInfo.integrity, 'verified');
    assert.equal(enrichment.snapshotInfo.sha256, expected, 'the digest reported is the one of the bytes in use');
    assert.equal(enrichment.snapshotInfo.bytes, Buffer.byteLength(remoteText));
    assert.equal(enrichment.snapshotInfo.expired, false);
    resetEnrichmentCache();
});

test('#292 a trailing-newline tolerant match reports the digest of the bytes held', async () => {
    resetEnrichmentCache();
    const remote = {
        meta: { generatedAt: new Date(Date.now() + 60_000).toISOString() },
        models: { 'newline-tolerant-model': { label: 'Newline Tolerant Model' } },
    };
    const body = JSON.stringify(remote);
    const served = body + '\n';
    // The manifest declares the digest of the stripped bytes, which #218 accepts.
    const expected = sha256Hex(body);
    const maniText = manifestDeclaring(expected);
    const routes = {
        [MANI_URL]: () => jsonResponse(maniText),
        [SNAP_URL]: () => jsonResponse(served),
    };
    const { result: enrichment } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: null,
            }),
        ),
    );
    assert.equal(enrichment.snapshotInfo.integrity, 'verified');
    assert.equal(
        enrichment.snapshotInfo.sha256,
        sha256Hex(served),
        'the reported digest is recomputable from the bytes, not the tolerant manifest statement',
    );
    assert.notEqual(enrichment.snapshotInfo.sha256, expected);
    resetEnrichmentCache();
});

test('#292 a degraded refresh still reports the local snapshot it kept', async () => {
    resetEnrichmentCache();
    const text = readFileSync(SNAPSHOT_FILE, 'utf8');
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => jsonResponse('{}'),
    };
    const { result: enrichment } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: null,
            }),
        ),
    );
    assert.equal(enrichment.snapshotInfo.source, 'bundled');
    assert.equal(enrichment.snapshotInfo.integrity, 'fallback');
    assert.equal(enrichment.snapshotInfo.fallbackReason, FALLBACK_REASONS.SNAPSHOT_DIGEST_MISMATCH);
    assert.equal(enrichment.snapshotInfo.sha256, sha256Hex(text));
    resetEnrichmentCache();
});

test('#292 a host hook that throws cannot break the fallback', async () => {
    resetEnrichmentCache();
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => jsonResponse('{}'),
    };
    const { result: enrichment } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: null,
                onFallback: () => {
                    throw new Error('the session log is gone');
                },
            }),
        ),
    );
    assert.equal(enrichment.integrity, 'fallback');
    assert.ok(enrichment.index.models, 'the panel must still get a usable index');
    resetEnrichmentCache();
});

test('#292 a rejecting host hook cannot break the fallback either', async () => {
    resetEnrichmentCache();
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring('0'.repeat(64))),
        [SNAP_URL]: () => jsonResponse('{}'),
    };
    const { result: enrichment } = await capturingWarnings(() =>
        withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: null,
                onFallback: () => Promise.reject(new Error('log write failed')),
            }),
        ),
    );
    assert.equal(enrichment.integrity, 'fallback');
    resetEnrichmentCache();
});

test('#292 a snapshot without models is rejected with a reason', async () => {
    // Only a missing/non-object `models` is a rejection: an empty object is still a verified
    // body and gets filtered later by newest(), exactly as before this change.
    const snapshotText = JSON.stringify({ meta: { generatedAt: '2026-12-01T00:00:00.000Z' } });
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(snapshotText))),
        [SNAP_URL]: () => jsonResponse(snapshotText),
    };
    const reasons = [];
    const result = await withFetchMock(routes, () =>
        fetchVerifiedSnapshot({
            snapshotUrl: SNAP_URL,
            manifestUrl: MANI_URL,
            onFallback: (info) => reasons.push(info.reason),
        }),
    );
    assert.equal(result, null);
    assert.deepEqual(reasons, [FALLBACK_REASONS.SNAPSHOT_WITHOUT_MODELS]);

    const empty = JSON.stringify({ meta: {}, models: {} });
    const accepted = await withFetchMock(
        {
            [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(empty))),
            [SNAP_URL]: () => jsonResponse(empty),
        },
        () => fetchVerifiedSnapshot({ snapshotUrl: SNAP_URL, manifestUrl: MANI_URL }),
    );
    assert.deepEqual(accepted, { meta: {}, models: {} }, 'the verification contract is unchanged');
});

test('#292 every fallback reason is a non-empty distinct sentence', () => {
    const values = Object.values(FALLBACK_REASONS);
    assert.ok(values.length >= 8, 'the table must cover every rejection site in fetchVerifiedSnapshot');
    assert.equal(new Set(values).size, values.length, 'reasons must be distinguishable in the log');
    for (const value of values) {
        assert.match(value, /^[a-z]/, 'reasons read as a clause inside the warning line');
    }
});

// ---------------------------------------------------------------------------
// Issue #307 - transient catalog fetch failures are retried with exponential
// backoff before the caller falls back to the bundled catalog. fetchImpl and
// sleepImpl are injected so the retry path is exercised without real network
// access and without real waits.
// ---------------------------------------------------------------------------

// Builds a fetchImpl that routes by URL through a per-URL script. A script is an
// array of actions; the Nth call runs the Nth action (the last one repeats). An
// action is either a response-shaped object, or a function that throws.
function scriptedFetch(script) {
    const attempts = {};
    const impl = async (url) => {
        const key = String(url);
        const actions = script[key];
        if (!actions) throw new Error('unexpected fetch: ' + key);
        const index = attempts[key] = (attempts[key] ?? 0) + 1;
        const action = actions[Math.min(index - 1, actions.length - 1)];
        if (typeof action === 'function') return action(index, key);
        return action;
    };
    impl.attempts = (url) => attempts[String(url)] ?? 0;
    return impl;
}

// A transient network fault shaped like undici's (TypeError whose cause carries the
// errno code), which is what real ECONNREFUSED/ETIMEDOUT look like at runtime.
function transient(code = 'ECONNREFUSED') {
    return () => {
        const err = new TypeError('fetch failed');
        err.cause = Object.assign(new Error(code), { code });
        throw err;
    };
}

// Records the backoff delays instead of waiting on them, so tests run instantly.
function sleepRecorder() {
    const delays = [];
    const impl = async (ms) => {
        delays.push(ms);
    };
    impl.delays = delays;
    return impl;
}

const SNAP_BODY = (label = 'GPT-6 Luna') => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label } } };
    return JSON.stringify(snapshot) + '\n';
};

test('#307 a transient failure is retried and the snapshot is accepted after it clears', async () => {
    const snapshotText = SNAP_BODY();
    const sleep = sleepRecorder();
    const fetchImpl = scriptedFetch({
        [MANI_URL]: [{ ok: true, text: async () => manifestDeclaring(sha256Hex(snapshotText)) }],
        [SNAP_URL]: [transient(), transient(), { ok: true, text: async () => snapshotText }],
    });
    const result = await fetchVerifiedSnapshot({
        snapshotUrl: SNAP_URL,
        manifestUrl: MANI_URL,
        fetchImpl,
        sleepImpl: sleep,
    });
    assert.ok(result, 'a snapshot that succeeds after retries must be returned');
    assert.equal(result.models.gpt6luna.label, 'GPT-6 Luna');
    assert.equal(fetchImpl.attempts(SNAP_URL), 3, 'two failures then a success is three attempts');
    assert.deepEqual(sleep.delays, [1000, 2000], 'the backoff grows 1s then 2s before the retry');
});

test('#307 retries are exhausted and the caller still degrades to null (never throws)', async () => {
    const snapshotText = SNAP_BODY();
    const sleep = sleepRecorder();
    const fetchImpl = scriptedFetch({
        [MANI_URL]: [{ ok: true, text: async () => manifestDeclaring(sha256Hex(snapshotText)) }],
        [SNAP_URL]: [transient()],
    });
    const result = await fetchVerifiedSnapshot({
        snapshotUrl: SNAP_URL,
        manifestUrl: MANI_URL,
        fetchImpl,
        sleepImpl: sleep,
    });
    assert.equal(result, null, 'an all-transient snapshot fetch must degrade to the fallback path');
    assert.equal(fetchImpl.attempts(SNAP_URL), SNAPSHOT_FETCH_RETRIES + 1, 'initial attempt plus the retries');
    assert.deepEqual(sleep.delays, [1000, 2000, 4000], 'the full exponential schedule runs once per retry');
});

test('#307 a 4xx/5xx response is terminal and is not retried', async () => {
    const snapshotText = SNAP_BODY();
    const sleep = sleepRecorder();
    const fetchImpl = scriptedFetch({
        [MANI_URL]: [{ ok: true, text: async () => manifestDeclaring(sha256Hex(snapshotText)) }],
        [SNAP_URL]: [{ ok: false, status: 503, text: async () => '' }],
    });
    const result = await fetchVerifiedSnapshot({
        snapshotUrl: SNAP_URL,
        manifestUrl: MANI_URL,
        fetchImpl,
        sleepImpl: sleep,
    });
    assert.equal(result, null);
    assert.equal(fetchImpl.attempts(SNAP_URL), 1, 'a server answer is not a transient wire fault');
    assert.deepEqual(sleep.delays, [], 'no backoff is spent on a non-retryable status');
});

test('#307 the backoff grows exponentially with the configured base and retries', async () => {
    const snapshotText = SNAP_BODY();
    const sleep = sleepRecorder();
    const fetchImpl = scriptedFetch({
        [MANI_URL]: [{ ok: true, text: async () => manifestDeclaring(sha256Hex(snapshotText)) }],
        [SNAP_URL]: [transient()],
    });
    await fetchVerifiedSnapshot({
        snapshotUrl: SNAP_URL,
        manifestUrl: MANI_URL,
        retries: 4,
        backoffBaseMs: 100,
        fetchImpl,
        sleepImpl: sleep,
    });
    assert.deepEqual(sleep.delays, [100, 200, 400, 800], 'base * 2^attempt across the retry budget');
    for (let i = 1; i < sleep.delays.length; i += 1) {
        assert.ok(sleep.delays[i] > sleep.delays[i - 1], 'delays strictly increase');
    }
});

test('#307 optional jitter stays inside the exponential budget', async () => {
    const snapshotText = SNAP_BODY();
    const sleep = sleepRecorder();
    const fetchImpl = scriptedFetch({
        [MANI_URL]: [{ ok: true, text: async () => manifestDeclaring(sha256Hex(snapshotText)) }],
        [SNAP_URL]: [transient()],
    });
    await fetchVerifiedSnapshot({
        snapshotUrl: SNAP_URL,
        manifestUrl: MANI_URL,
        retries: 3,
        backoffBaseMs: 1000,
        jitter: true,
        fetchImpl,
        sleepImpl: sleep,
    });
    assert.equal(sleep.delays.length, 3);
    sleep.delays.forEach((ms, attempt) => {
        const raw = 1000 * 2 ** attempt;
        assert.ok(ms >= 1 && ms <= raw, `jittered delay ${ms} stays within (0, ${raw}]`);
    });
});

test('#307 the onRetry hook reports the attempt number for each retry', async () => {
    const snapshotText = SNAP_BODY();
    const retries = [];
    const fetchImpl = scriptedFetch({
        [MANI_URL]: [{ ok: true, text: async () => manifestDeclaring(sha256Hex(snapshotText)) }],
        [SNAP_URL]: [transient(), transient(), { ok: true, text: async () => snapshotText }],
    });
    await fetchVerifiedSnapshot({
        snapshotUrl: SNAP_URL,
        manifestUrl: MANI_URL,
        fetchImpl,
        sleepImpl: async () => {},
        onRetry: (info) => retries.push(info),
    });
    assert.equal(retries.length, 2, 'one report per retry');
    assert.deepEqual(retries.map((r) => r.attempt), [1, 2], 'attempt numbers ascend from 1');
    assert.ok(retries.every((r) => r.reason === 'ECONNREFUSED'), 'the transient cause is reported');
});

test('#307 loadEnrichment retries a flaky catalog and still serves the verified snapshot', async () => {
    resetEnrichmentCache();
    const snapshotText = SNAP_BODY('Retried');
    const sleep = sleepRecorder();
    const fetchImpl = scriptedFetch({
        [MANI_URL]: [{ ok: true, text: async () => manifestDeclaring(sha256Hex(snapshotText)) }],
        [SNAP_URL]: [transient('ETIMEDOUT'), { ok: true, text: async () => snapshotText }],
    });
    const enrichment = await loadEnrichment({
        force: true,
        snapshotUrl: SNAP_URL,
        manifestUrl: MANI_URL,
        manifestPin: null,
        fetchImpl,
        sleepImpl: sleep,
    });
    assert.equal(enrichment.integrity, 'verified', 'a retry that clears must land as a verified refresh');
    assert.equal(enrichment.snapshotInfo.fallbackReason, null);
    assert.deepEqual(sleep.delays, [1000], 'one retry, one backoff step');
    resetEnrichmentCache();
});

test('#307 the exported retry budget is a sane default', () => {
    assert.ok(SNAPSHOT_FETCH_RETRIES >= 1, 'there must be at least one retry');
    assert.ok(SNAPSHOT_BACKOFF_BASE_MS > 0, 'the backoff must wait a finite amount');
});


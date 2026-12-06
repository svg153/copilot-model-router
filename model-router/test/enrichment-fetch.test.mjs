// Enrichment fetch tests (issue #431 split of enrichment.test.mjs): issues
// #218 (SHA integrity verification), #277 (pinned manifest TOFU break) and
// #234 (concurrent snapshot+manifest pair behind a shared deadline). Asserts
// unchanged from the original monolith; fixtures live in
// ./helpers/enrichment-helpers.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
    fetchVerifiedSnapshot,
    loadEnrichment,
    readPinnedManifestSha,
    resetEnrichmentCache,
    SNAPSHOT_FILE,
    SNAPSHOT_FETCH_TIMEOUT_MS,
    SNAPSHOT_PAIR_DEADLINE_MS,
} from "../enrichment.mjs";
import {
    concurrent,
    delayedFetch,
    jsonResponse,
    MANI_URL,
    manifestDeclaring,
    newTracker,
    sha256Hex,
    SNAP_URL,
    verifiedPair,
    withFetchMock,
} from "./helpers/enrichment-helpers.mjs";

// ---------------------------------------------------------------------------
// Issue #218 - runtime integrity verification of the enrichment snapshot.
// SNAPSHOT_URL points at the mutable main branch, so a remote snapshot is only
// trusted when its bytes match the SHA declared by the integrity manifest that
// refresh-data.yml regenerates in the same reviewed PR. On mismatch, timeout or
// any fetch error the remote is rejected and the caller falls back to cache.
// ---------------------------------------------------------------------------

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

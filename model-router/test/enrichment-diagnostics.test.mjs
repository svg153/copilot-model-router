// Enrichment diagnostics tests (issue #431 split of enrichment.test.mjs):
// issue #292 (inspectable fallback reasons, snapshotInfo digests, host hooks)
// and issue #307 (transient-failure retries with exponential backoff). Asserts
// unchanged from the original monolith; fixtures live in
// ./helpers/enrichment-helpers.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
    fetchVerifiedSnapshot,
    loadEnrichment,
    resetEnrichmentCache,
    FALLBACK_REASONS,
    SNAPSHOT_FILE,
    SNAPSHOT_TTL_MS,
    SNAPSHOT_FETCH_RETRIES,
    SNAPSHOT_BACKOFF_BASE_MS,
} from "../enrichment.mjs";
import {
    capturingWarnings,
    jsonResponse,
    MANI_URL,
    manifestDeclaring,
    scriptedFetch,
    sha256Hex,
    sleepRecorder,
    SNAP_BODY,
    SNAP_URL,
    transient,
    withFetchMock,
} from "./helpers/enrichment-helpers.mjs";

// ---------------------------------------------------------------------------
// Issue #292 - the fallback transition is loud and inspectable.
// Every rejection in fetchVerifiedSnapshot used to be a bare `return null`, so a
// catalog that stopped refreshing looked identical to a healthy one. Now the
// transition logs one warning naming the cause, reports it to the host hook, and
// loadEnrichment exposes snapshotInfo (source, integrity, digest, age) so /catalog
// can say which snapshot the panel is showing. The happy path stays silent.
// ---------------------------------------------------------------------------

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

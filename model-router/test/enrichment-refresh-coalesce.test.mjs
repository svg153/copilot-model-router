// Issue #819: single-flight on the forced refresh path of loadEnrichment. N
// concurrent forced refreshes (e.g. N GET /data?refresh=1 landing on
// fetchBenchmarks → loadEnrichment({force:true})) must trigger exactly one
// snapshot download + manifest verification while every caller waits on the
// same result. The flight slot clears when it settles, so the next refresh
// starts fresh, and refreshes targeting different URLs never merge onto one
// flight (same keying reasoning as the fetchCatalog coalescer, issue #662).
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadEnrichment, resetEnrichmentCache } from "../enrichment.mjs";
import {
    delayedFetch,
    MANI_URL,
    manifestDeclaring,
    sha256Hex,
    SNAP_URL,
    withFetchMock,
} from "./helpers/enrichment-helpers.mjs";

const snapshotText =
    JSON.stringify({
        meta: { generatedAt: "2026-12-01T00:00:00.000Z" },
        models: { gpt6luna: { label: "GPT-6 Luna" } },
    }) + "\n";
const manifestText = manifestDeclaring(sha256Hex(snapshotText));

const options = {
    force: true,
    snapshotUrl: SNAP_URL,
    manifestUrl: MANI_URL,
    manifestPin: sha256Hex(manifestText),
};

// Counting fetch spy: records every URL it serves, then answers through the
// shared delayedFetch fixture so the abort/deadline plumbing stays realistic.
function spyRoutes(payloadByManifest, delayMs) {
    const calls = [];
    const spy = (payloadText) => async (url, opts) => {
        calls.push(String(url));
        return delayedFetch(payloadText, delayMs)(url, opts);
    };
    const routes = {
        [MANI_URL]: spy(payloadByManifest),
        [SNAP_URL]: spy(snapshotText),
    };
    return { calls, routes };
}

test("#819 N concurrent forced refreshes → 1 download, all callers share the result", async () => {
    resetEnrichmentCache();
    const { calls, routes } = spyRoutes(manifestText, 30);
    try {
        const results = await withFetchMock(routes, () =>
            Promise.all([1, 2, 3, 4, 5].map(() => loadEnrichment(options)))
        );
        assert.equal(
            calls.filter((url) => url === SNAP_URL).length,
            1,
            "concurrent forced refreshes must coalesce into a single snapshot download"
        );
        assert.equal(
            calls.filter((url) => url === MANI_URL).length,
            1,
            "the manifest must be verified once per tick as well"
        );
        for (const result of results) {
            assert.equal(result, results[0], "every caller must receive the same enrichment object");
            assert.equal(result.integrity, "verified");
        }
    } finally {
        resetEnrichmentCache();
    }
});

test("#819 the flight slot clears on settle: the next refresh downloads again", async () => {
    resetEnrichmentCache();
    const { calls, routes } = spyRoutes(manifestText, 5);
    try {
        await withFetchMock(routes, () => loadEnrichment(options));
        await withFetchMock(routes, () => loadEnrichment(options));
        assert.equal(
            calls.filter((url) => url === SNAP_URL).length,
            2,
            "a refresh after the previous flight settled must start a fresh download"
        );
    } finally {
        resetEnrichmentCache();
    }
});

test("#819 refreshes with different targets never coalesce onto one flight", async () => {
    resetEnrichmentCache();
    const otherSnapshotUrl = "https://example.invalid/snapshot-other.json";
    const otherManifestUrl = "https://example.invalid/manifest-other.json";
    const calls = [];
    const spy = (payloadText) => async (url, opts) => {
        calls.push(String(url));
        return delayedFetch(payloadText, 30)(url, opts);
    };
    const routes = {
        [MANI_URL]: spy(manifestText),
        [SNAP_URL]: spy(snapshotText),
        [otherManifestUrl]: spy(manifestText),
        [otherSnapshotUrl]: spy(snapshotText),
    };
    try {
        await withFetchMock(routes, () =>
            Promise.all([
                loadEnrichment({ ...options, snapshotUrl: otherSnapshotUrl, manifestUrl: otherManifestUrl }),
                loadEnrichment(options),
            ])
        );
        assert.equal(calls.filter((url) => url === SNAP_URL).length, 1);
        assert.equal(calls.filter((url) => url === otherSnapshotUrl).length, 1);
        assert.equal(calls.length, 4, "each target pair must fetch its own snapshot + manifest");
    } finally {
        resetEnrichmentCache();
    }
});

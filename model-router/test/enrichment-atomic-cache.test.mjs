// Issue #658: the enrichment cache write must be atomic (writeAtomic). A
// mid-write failure (disk full) or a crash during the write can no longer
// truncate the cache file: the tmp write fails before any rename happens, so
// the previous snapshot survives byte-for-byte intact and readable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnrichment, resetEnrichmentCache } from "../enrichment.mjs";
import { injectFsFailure, clearInjectedFsFailure } from "../persistence/atomic-write.mjs";
import {
    MANI_URL,
    SNAP_URL,
    jsonResponse,
    manifestDeclaring,
    sha256Hex,
    withFetchMock,
} from "./helpers/enrichment-helpers.mjs";

test("#658 a failed cache write leaves the previous snapshot intact and readable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "model-router-658-"));
    const cacheFile = join(dir, "enrichment-cache.json");
    const previous = {
        meta: { generatedAt: "2020-01-01T00:00:00.000Z" },
        models: { old: { label: "Old Model", vendor: "TestCo" } },
    };
    const previousText = JSON.stringify(previous);
    await writeFile(cacheFile, previousText, "utf8");

    const fresh = {
        meta: { generatedAt: new Date(Date.now() + 60_000).toISOString() },
        models: { future: { label: "Future Model", vendor: "TestCo" } },
    };
    const freshText = JSON.stringify(fresh);
    const routes = {
        [MANI_URL]: () => jsonResponse(manifestDeclaring(sha256Hex(freshText))),
        [SNAP_URL]: () => jsonResponse(freshText),
    };

    // Double-gated seam (#198/#462): the runner sets NODE_ENV=test; arming the
    // flag here is consumed and cleared within this test only.
    process.env.COPILOT_ROUTER_FS_INJECTION = "1";
    try {
        resetEnrichmentCache();
        // Simulate the crash point: the tmp write fails (disk full), so the
        // rename that would replace the cache file never happens.
        injectFsFailure("writeFile", cacheFile, { code: "ENOSPC", message: "disk full" });
        const enrichment = await withFetchMock(routes, () =>
            loadEnrichment({
                force: true,
                cacheFile,
                snapshotUrl: SNAP_URL,
                manifestUrl: MANI_URL,
                manifestPin: null,
            }),
        );
        // The fresh snapshot is still served in memory...
        assert.equal(enrichment.integrity, "verified");
        assert.equal(enrichment.source, "downloaded");
        assert.equal(enrichment.index.models.future.label, "Future Model");
        // ...while the on-disk cache is the untouched previous snapshot...
        const afterText = await readFile(cacheFile, "utf8");
        assert.equal(afterText, previousText, "the cache file must keep the previous bytes");
        // ...and it parses back to a readable snapshot.
        const parsed = JSON.parse(afterText);
        assert.equal(parsed.models.old.label, "Old Model");
        // The failed write also leaves no tmp debris next to the cache file.
        const leftovers = (await readdir(dir)).filter((name) => name.endsWith(".tmp"));
        assert.deepEqual(leftovers, [], "no tmp file may be stranded by the failed write");
    } finally {
        clearInjectedFsFailure();
        delete process.env.COPILOT_ROUTER_FS_INJECTION;
        resetEnrichmentCache();
        await rm(dir, { recursive: true, force: true });
    }
});

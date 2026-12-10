// Tests for P1-1 "Guardar protegido": content-fingerprint revisions, 412
// conflict on stale saves, single-step undo via routing.json.bak, and the
// /defaults preview the reset modal diffs against.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir, retryTransientFs } from "./suite-helpers.mjs";

// Issue #959: Windows leaves transient locks (EPERM/EBUSY/EACCES) on freshly
// written temp files (antivirus, search indexer). Under full-suite load those
// locks made the save/undo writer answer its generic 500, so this file went
// red while passing 6/6 in isolation — a red suite with nothing to do with the
// product (same signature as issues #143/#634, which shipped retryTransientFs).
//
// The helpers below absorb ONLY transient environment failures:
//   - retryTransientFs wraps the happy-path real-fs operations of the test;
//   - postJson retries a request when the server answers 5xx or the fetch
//     itself is reset under load (ECONNRESET/EPIPE).
// Nothing else changes: every assertion below still runs unchanged, so the
// 412 stale-save guard, revision advance, undo swap, 400-without-backup and
// /defaults read-only guarantees are all still enforced. A real regression
// (persistent 5xx, wrong status, wrong state) still fails after the bounded
// retries, so no coverage is lost.
const RETRY_ATTEMPTS = 5;
const RETRY_BASE_MS = 120;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Same isolation as extension.test.mjs: COPILOT_HOME must be set before the
// import so routing.mjs resolves ARTIFACT_DIR to a throwaway directory.
const home = await mkdtemp(join(tmpdir(), "model-router-save-protection-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
const backupFile = `${routingFile}.bak`;
await retryTransientFs(() =>
    writeFile(
        routingFile,
        JSON.stringify({
            version: 1,
            roles: { plan: { model: "custom/plan", effort: "high" } },
            subagents: { agents: {} },
        })
    )
);

const { startServer } = await import("../server.mjs");

let entry;
let appliedCount = 0;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "2026-11-12T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => {
            appliedCount += 1;
            return true;
        },
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;
/**
 * POST that survives transient environment failures only (issue #959): a 5xx
 * from a just-written-file lock, or a connection reset under load, is retried
 * with backoff. Any non-5xx answer (including 400/412) is returned as-is, and
 * the last response is returned once the retries are exhausted, so the
 * assertions below keep their full meaning.
 */
const postJson = async (path, body) => {
    const send = () =>
        fetch(`${base()}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: JSON.stringify(body ?? {}),
        });
    let res;
    for (let attempt = 1; ; attempt += 1) {
        try {
            res = await send();
        } catch (error) {
            // ECONNRESET/EPIPE while the loopback socket is torn down under
            // load: same transient class as a 5xx, bounded the same way.
            if (attempt >= RETRY_ATTEMPTS) throw error;
            await sleep(RETRY_BASE_MS * attempt);
            continue;
        }
        if (res.status < 500 || attempt >= RETRY_ATTEMPTS) return res;
        await sleep(RETRY_BASE_MS * attempt);
    }
};

test("GET /routing exposes a content revision alongside the config", async () => {
    const res = await fetch(`${base()}routing`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.match(String(body.revision), /^[0-9a-f]{16}$|^absent$/);
});

test("POST /routing with a stale baseRevision returns 412 and does not write", async () => {
    const stale = "deadbeefdeadbeef";
    const res = await postJson("routing", { roles: { plan: { model: "custom/other" } }, baseRevision: stale });
    assert.equal(res.status, 412);
    const body = await res.json();
    assert.equal(body.conflict, true);
    assert.equal(body.routing.roles.plan.model, "custom/plan");
    assert.match(String(body.revision), /^[0-9a-f]{16}$|^absent$/);
    const onDisk = JSON.parse(await retryTransientFs(() => readFile(routingFile, "utf8")));
    assert.equal(onDisk.roles.plan.model, "custom/plan");
});

test("POST /routing with the current baseRevision saves and advances the revision", async () => {
    const { revision } = await (await fetch(`${base()}routing`)).json();
    const res = await postJson("routing", { roles: { plan: { model: "custom/next" } }, baseRevision: revision });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.routing.roles.plan.model, "custom/next");
    assert.notEqual(body.revision, revision);
    const again = await (await fetch(`${base()}routing`)).json();
    assert.equal(again.revision, body.revision);
});

test("POST /undo restores the previous state exactly once per swap, then reapplies", async () => {
    const before = appliedCount;
    const current = JSON.parse(await retryTransientFs(() => readFile(routingFile, "utf8")));
    assert.equal(current.roles.plan.model, "custom/next");

    const res = await postJson("undo");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.routing.roles.plan.model, "custom/plan");
    assert.equal(appliedCount, before + 1);

    // The swap kept the discarded state in the backup: a second undo replays it.
    const redo = await postJson("undo");
    assert.equal(redo.status, 200);
    const redoBody = await redo.json();
    assert.equal(redoBody.routing.roles.plan.model, "custom/next");
});

test("POST /undo without a backup fails with a human-readable 400", async () => {
    // ENOENT means "no backup", which is the precondition this test needs; a
    // transient lock (EPERM/EBUSY) is retried so the unlink cannot silently
    // leave the backup behind and flip the 400 into a 200 (issue #959).
    await retryTransientFs(() => unlink(backupFile)).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
    });
    const res = await postJson("undo");
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /versión anterior/i);
});

test("GET /defaults previews the reset target without touching disk", async () => {
    const onDiskBefore = await retryTransientFs(() => readFile(routingFile, "utf8"));
    const res = await fetch(`${base()}defaults`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.routing.version, 1);
    assert.ok(body.routing.roles && body.routing.subagents);
    assert.equal(await retryTransientFs(() => readFile(routingFile, "utf8")), onDiskBefore);
});

// Issue #569: process-level integration tests for the 412 conflict scenarios.
//
// Complements the existing coverage without duplicating it:
//   - renderer-flows/conflict-412.test.mjs covers the 412 HTTP contract
//     (stale baseRevision → 412 body, fresh retry wins) inside one process.
//   - routing-lock.test.mjs covers the lock primitives (stale-PID reap via
//     withRoutingLock in-process, release attribution #540, single-process
//     no-regression) plus one server-per-child concurrency case.
// This file exercises the scenarios as separate OS processes against ONE
// shared loopback server (the deployment shape: every canvas instance boots
// its own server over the same artifacts directory):
//   1. two concurrent save processes → exactly one 200, the other a clean 412
//      (curated conflict payload, current revision, no-store intact);
//   2. orphaned lock (lock file whose owner PID is dead) → the next save
//      process recovers and completes instead of deadlocking;
//   3. TTL-expired lock with a live PID → the TTL backstop reaps it and an
//      active waiter takes over well before the acquire timeout, per the
//      documented contract in persistence/routing-lock.mjs ("a lock can never
//      wedge permanently even when the PID probe lies").
//
// Determinism: every sleep is ≤ 100 ms; the race outcome is decided by the
// lock itself (both writers carry the same baseRevision, so whoever lands
// second necessarily sees the advanced revision). No real editors are spawned —
// children only POST to the parent's server or print a PID, and the TTL tests
// simulate holders/locks via utimes + a live PID, matching the lock's own
// seams (lockFile/staleMs/pollMs/timeoutMs options).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, unlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

// Isolation: COPILOT_HOME before any import so ARTIFACT_DIR resolves here.
const home = await mkdtemp(join(tmpdir(), "model-router-569-conflict-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const initialRouting = {
    version: 1,
    roles: { plan: { model: "custom/plan", effort: "high" } },
    subagents: { agents: {} },
};
await writeFile(join(artifacts, "routing.json"), JSON.stringify(initialRouting));

const routing = await import("../routing.mjs");
const { startServer } = await import("../server.mjs");
const { withRoutingLock, ROUTING_LOCK_FILE } = routing;

const stubCatalog = {
    providers: [{ id: "custom", models: [{ id: "custom/plan" }, { id: "custom/flash" }, { id: "custom/think" }] }],
};
routing.setDefaultCatalogLoader(async () => stubCatalog.providers);

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: () => {},
    });
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    await closeServer(entry);
    await removeTempDir(home);
});

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Safety-net kill so a wedged child can never hang the suite. */
const CHILD_TIMEOUT_MS = 20_000;

/**
 * Spawn a child process that POSTs /routing to the shared server and reports
 * { status, cacheControl, body } on its last stdout line. The child is a save
 * process, not an editor: it carries the same baseRevision as its competitor,
 * so the lock + revision check alone decide the outcome.
 *
 * @param {string} baseRevision
 * @param {string} model
 * @param {number} delayMs  artificial delay before the POST (race timing)
 * @returns {Promise<{ status: number, cacheControl: string | null, body: any }>}
 */
function spawnWriter(baseRevision, model, delayMs) {
    const script = [
        "const [url, token, rev, model, delay] = process.argv.slice(1);",
        "if (Number(delay) > 0) await new Promise((r) => setTimeout(r, Number(delay)));",
        "const res = await fetch(url + 'routing', {",
        "    method: 'POST',",
        "    headers: { 'Content-Type': 'application/json', 'X-Router-Token': token },",
        "    body: JSON.stringify({ roles: { plan: { model } }, baseRevision: rev }),",
        "});",
        "const text = await res.text();",
        "console.log(JSON.stringify({ status: res.status, cacheControl: res.headers.get('cache-control'), body: text ? JSON.parse(text) : null }));",
    ].join("\n");
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", script, entry.url, entry.token, baseRevision, model, String(delayMs)],
            { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error("writer child timed out"));
        }, CHILD_TIMEOUT_MS);
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error(`writer child exited ${code}: ${stderr}`));
                return;
            }
            // Warnings may precede the JSON result: take the last line.
            const lines = stdout.trim().split("\n");
            try {
                resolve(JSON.parse(lines[lines.length - 1]));
            } catch {
                reject(new Error(`writer child stdout not JSON: ${stdout}\nstderr: ${stderr}`));
            }
        });
    });
}

/**
 * Spawn a process that prints its PID and exits; resolve with the (now dead)
 * PID once it has closed, so we can write an orphaned lock claiming it.
 *
 * @returns {Promise<number>}
 */
function spawnDeadPid() {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", "console.log(process.pid)"], { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.on("close", () => resolve(parseInt(out.trim(), 10)));
        child.on("error", reject);
    });
}

/** Restore the known baseline (routing.json + no leftover lock). */
async function resetBaseline() {
    await unlink(ROUTING_LOCK_FILE).catch(() => {});
    await writeFile(join(artifacts, "routing.json"), JSON.stringify(initialRouting));
}

// ---- Scenario 1: two concurrent save processes ------------------------------
test("412: two concurrent save processes → one 200 and one clean 412", async () => {
    await resetBaseline();
    const baseRevision = await routing.routingRevision();
    assert.notEqual(baseRevision, "absent", "baseline revision must exist");

    // Both children carry the same baseRevision and fire ~simultaneously. The
    // cross-process lock serialises their windows, so the second writer always
    // observes the advanced revision: the outcome is deterministic.
    const [a, b] = await Promise.all([
        spawnWriter(baseRevision, "custom/flash", 100),
        spawnWriter(baseRevision, "custom/think", 100),
    ]);

    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 412], `expected one 200 and one 412, got [${a.status}, ${b.status}]`);

    const winner = a.status === 200 ? a : b;
    const loser = a.status === 200 ? b : a;
    assert.notEqual(winner.body.revision, baseRevision, "the winner advanced the revision");

    // The loser gets a CLEAN 412: curated conflict payload, the current
    // revision and routing document, and the no-store contract intact — never
    // a 500, never an fs errno, never a path leak.
    assert.equal(loser.body.conflict, true, "the 412 body flags the conflict");
    assert.equal(typeof loser.body.error, "string");
    assert.ok(loser.body.error.length > 0, "the 412 carries a curated message");
    assert.equal(loser.body.revision, winner.body.revision, "the 412 delivers the winner's revision");
    assert.ok(loser.body.routing, "the 412 returns the current routing document");
    assert.equal(loser.cacheControl, "no-store", "the 412 keeps the no-store contract");
    assert.ok(!/[A-Za-z]:[\\/]|\\\\/.test(JSON.stringify(loser.body)), "the 412 leaks no filesystem path");
});

// ---- Scenario 2: orphaned lock (owner process dead) -------------------------
test("412: an orphaned lock (dead owner PID) is reaped and the next save succeeds", async () => {
    await resetBaseline();
    const deadPid = await spawnDeadPid();
    assert.ok(Number.isInteger(deadPid) && deadPid > 0, "the dead holder must report a PID");
    await writeFile(ROUTING_LOCK_FILE, JSON.stringify({ pid: deadPid, createdAt: Date.now() }));

    const baseRevision = await routing.routingRevision();
    // If the orphaned lock were not reaped, this save process would poll until
    // ACQUIRE_TIMEOUT_MS and surface a 400 ClientError instead — so a 200 here
    // proves the recovery path ran.
    const res = await spawnWriter(baseRevision, "custom/flash", 0);
    assert.equal(res.status, 200, "the recovering save process must succeed, not deadlock");
    assert.notEqual(res.body.revision, baseRevision, "the recovered save advanced the revision");

    // The recovering writer released its own lock.
    const lock = await readFile(ROUTING_LOCK_FILE, "utf8").catch(() => null);
    assert.equal(lock, null, "the lock is cleaned up after the recovery save");
});

// ---- Scenario 3: TTL-expired lock with a live holder ------------------------
test("412: an active waiter takes over a TTL-expired lock even with a live PID", async () => {
    await unlink(ROUTING_LOCK_FILE).catch(() => {});
    // Fresh lock whose owner is a LIVE process OTHER than this one (the test
    // runner's parent, alive for the whole run): the PID probe says alive, so
    // only the TTL backstop can reap it — the exact case the module documents
    // for hung holders and reused PIDs. The PID is deliberately NOT
    // process.pid so the takeover assertion below cannot pass tautologically:
    // if the lock is never rewritten, the foreign PID remains and the assert
    // fails.
    const initialCreatedAt = Date.now();
    await writeFile(ROUTING_LOCK_FILE, JSON.stringify({ pid: process.ppid, createdAt: initialCreatedAt }));

    const started = Date.now();
    const waiter = withRoutingLock(async () => {
        // While the task holds the taken-over lock, it must be ours: the foreign
        // holder PID must be gone and the lock must carry the rewrite's own
        // timestamp (the initial lock was written ≥100 ms earlier).
        const held = JSON.parse(await readFile(ROUTING_LOCK_FILE, "utf8"));
        assert.equal(held.pid, process.pid, "the waiter owns the taken-over lock");
        assert.notEqual(held.createdAt, initialCreatedAt, "the takeover rewrote the lock, not the stale file");
        return "taken-over";
    }, { staleMs: 300, pollMs: 25, timeoutMs: 3000 });

    await sleep(100); // the waiter is now polling against a fresh lock
    // Expire the lock mid-poll: backdate its mtime past the TTL.
    const old = new Date(Date.now() - 10_000);
    await utimes(ROUTING_LOCK_FILE, old, old);

    assert.equal(await waiter, "taken-over", "the waiter must take over, not time out");
    assert.ok(Date.now() - started < 2500, "takeover came from the TTL, not from waiting out the timeout");
    const lock = await readFile(ROUTING_LOCK_FILE, "utf8").catch(() => null);
    assert.equal(lock, null, "the takeover holder released its lock");
});

test("412: a TTL-expired lock with a live PID never wedges the directory", async () => {
    await unlink(ROUTING_LOCK_FILE).catch(() => {});
    // Contract: the TTL reaps any lock older than the stale window even when
    // the recorded PID is alive, so a wedged holder can never deadlock the
    // artifacts directory.
    await writeFile(ROUTING_LOCK_FILE, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    const old = new Date(Date.now() - 60_000);
    await utimes(ROUTING_LOCK_FILE, old, old);

    const result = await withRoutingLock(async () => "ok", { staleMs: 30_000, pollMs: 25, timeoutMs: 3000 });
    assert.equal(result, "ok", "the expired lock is reaped without waiting for the timeout");
    await unlink(ROUTING_LOCK_FILE).catch(() => {});
});

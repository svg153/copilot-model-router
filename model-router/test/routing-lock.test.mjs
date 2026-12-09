// Issue #523: cross-process lock tests for routing.json.
//
// Three scenarios:
//   (i)  cross-process concurrency — two child processes POST /routing
//        simultaneously over the same COPILOT_HOME; exactly one must succeed
//        and the other must receive 412 (the revision-check inside the lock
//        detects the first writer's change).
//   (ii) stale-lock recovery — a lock file whose PID is dead must be reaped
//        automatically so the next writer proceeds without deadlock.
//   (iii) single-process no-regression — a normal single-process save still
//        works (the lock does not break the existing flow).
//
// Cross-process tests spawn real child processes (node:child_process) to get
// genuine OS-level parallelism; polling with timeouts keeps them stable on
// Windows (see model-router/persistence/routing-lock.mjs for the lock design).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rmdir, writeFile, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation: set COPILOT_HOME before any import so routing.mjs resolves
// ARTIFACT_DIR to this temp dir.
const home = await mkdtemp(join(tmpdir(), "model-router-523-lock-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

// Write an initial routing.json so the revision check has a baseline.
const initialRouting = {
    version: 1,
    roles: { plan: { model: "custom/plan", effort: "high" } },
    subagents: { agents: {} },
};
await writeFile(join(artifacts, "routing.json"), JSON.stringify(initialRouting));

const { withRoutingLock, ROUTING_LOCK_FILE } = await import("../routing.mjs");

// Stub catalog for saveRouting validation (same pattern as server-routes.test.mjs).
const stubCatalog = { providers: [{ id: "custom", models: [{ id: "custom/plan" }, { id: "custom/flash" }] }] };

/**
 * Spawn a child process that boots a loopback server, POSTs /routing, and
 * reports { status, revision } back via stdout. Each child uses the same
 * COPILOT_HOME (inherited from the parent env), so both share the same
 * routing.json and the lock serialises them.
 *
 * @param {string} homeDir  the shared COPILOT_HOME
 * @param {string} baseRevision  the revision the child will send
 * @param {number} delayMs  artificial delay before the POST (simulates race timing)
 * @returns {Promise<{ status: number, revision: string }>}
 */
function spawnWriter(homeDir, baseRevision, delayMs) {
    return new Promise((resolve, reject) => {
        const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
        const serverUrl = pathToFileURL(join(repoRoot, "model-router", "server.mjs")).href;
        const routingUrl = pathToFileURL(join(repoRoot, "model-router", "routing.mjs")).href;
        const script = `
import { startServer } from ${JSON.stringify(serverUrl)};
const routing = await import(${JSON.stringify(routingUrl)});
routing.setDefaultCatalogLoader(async () => (${JSON.stringify(stubCatalog)}).providers);
const entry = await startServer({
    fetchCatalog: async () => (${JSON.stringify(stubCatalog)}),
    fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
    applySubagentSettings: async () => true,
    logError: () => {},
});
const delay = ${delayMs};
if (delay > 0) await new Promise(r => setTimeout(r, delay));
const token = entry.token;
const res = await fetch(entry.url + "routing", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Router-Token": token },
    body: JSON.stringify({ roles: { plan: { model: "custom/flash" } }, baseRevision: ${JSON.stringify(baseRevision)} }),
});
const text = await res.text();
const json = text ? JSON.parse(text) : {};
console.log(JSON.stringify({ status: res.status, revision: json.revision, error: json.error }));
entry.server.closeAllConnections?.();
entry.server.close();
`;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
            env: { ...process.env, COPILOT_HOME: homeDir },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.on("close", (code) => {
            if (code !== 0) {
                reject(new Error(`child exited ${code}: ${stderr}`));
                return;
            }
            // The child may emit warnings on stdout before the JSON result;
            // take the last line, which is the JSON we wrote.
            const lines = stdout.trim().split("\n");
            const jsonLine = lines[lines.length - 1];
            try {
                resolve(JSON.parse(jsonLine));
            } catch (e) {
                reject(new Error(`child stdout not JSON: ${stdout}\nstderr: ${stderr}`));
            }
        });
        // Timeout safety net: 30s per child.
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error("child timed out after 30s"));
        }, 30_000);
        child.on("close", () => clearTimeout(timer));
    });
}

// ---- (i) cross-process concurrency -----------------------------------------
// Two processes POST /routing simultaneously with the same baseRevision.
// The lock serialises them: the first acquires, writes (revision changes),
// releases; the second acquires, sees the new revision, and gets 412.
test("cross-process concurrency: exactly one 200 and one 412", async () => {
    // Reset routing.json so we have a known revision.
    await writeFile(join(artifacts, "routing.json"), JSON.stringify(initialRouting));
    // Read the current revision so both children send the same baseRevision.
    const { routingRevision } = await import("../routing.mjs");
    const baseRevision = await routingRevision();
    assert.ok(baseRevision, "baseline revision must exist");

    // Spawn both children. The second has a small delay so it doesn't fire
    // before the first has even booted its server; the lock serialises them.
    const [r1, r2] = await Promise.all([
        spawnWriter(home, baseRevision, 0),
        spawnWriter(home, baseRevision, 100),
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 412], `expected one 200 and one 412, got [${r1.status}, ${r2.status}]`);

    // The 412 response must carry the conflict flag and the current revision.
    const conflict = r1.status === 412 ? r1 : r2;
    assert.ok(conflict.revision, "the 412 response carries a revision");
    assert.notEqual(conflict.revision, baseRevision, "the revision advanced past the baseline");
});

// ---- (ii) stale-lock recovery ----------------------------------------------
// Create a lock file whose PID is dead (we spawn a short-lived process, let it
// exit, then use its PID). The next acquirer must reap the stale lock and
// proceed without deadlock.
test("stale lock (dead PID) is recovered without deadlock", async () => {
    // Remove any existing lock file first.
    await unlink(ROUTING_LOCK_FILE).catch(() => {});

    // Spawn a process that just prints its PID and exits immediately.
    const deadPid = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", "console.log(process.pid)"], { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.on("close", () => resolve(parseInt(out.trim(), 10)));
        child.on("error", reject);
    });

    // Write a stale lock file claiming that dead PID.
    await writeFile(ROUTING_LOCK_FILE, JSON.stringify({ pid: deadPid, createdAt: Date.now() }));

    // The lock should be stale; withRoutingLock must reap it and proceed.
    const result = await withRoutingLock(async () => "ok", { timeoutMs: 3000 });
    assert.equal(result, "ok", "stale lock must not deadlock the acquirer");

    // The lock file should be gone (released by the acquirer).
    const exists = await readFile(ROUTING_LOCK_FILE, "utf8").catch(() => null);
    assert.equal(exists, null, "lock file should be cleaned up after release");
});

// ---- (iv) release must not unlink a lock it cannot attribute (issue #540) ---
// If the lock file was replaced mid-hold (TTL reaped our hold and another
// writer re-granted it, or content became unparseable), release() must NOT
// unlink it: the new holder's lock would be destroyed (TOCTOU). The stale
// reaper cleans it up instead.
test("release does not unlink a lock replaced mid-hold", async () => {
    await unlink(ROUTING_LOCK_FILE).catch(() => {});

    const foreignPid = 999_999_999; // almost certainly not alive; irrelevant here
    await withRoutingLock(async () => {
        // Simulate another process re-granting the lock while we still hold it.
        await writeFile(ROUTING_LOCK_FILE, JSON.stringify({ pid: foreignPid, createdAt: Date.now() }));
    }, { timeoutMs: 3000 });

    const exists = await readFile(ROUTING_LOCK_FILE, "utf8").catch(() => null);
    assert.notEqual(exists, null, "the replaced lock must survive our release");
    assert.equal(JSON.parse(exists).pid, foreignPid, "the replaced lock content must be untouched");

    await unlink(ROUTING_LOCK_FILE).catch(() => {});
});

test("release does not unlink an unparseable lock mid-hold", async () => {
    await unlink(ROUTING_LOCK_FILE).catch(() => {});

    await withRoutingLock(async () => {
        // Corrupted/partial content: ownership cannot be attributed, so release
        // must leave the file alone (a concurrent writer may own it).
        await writeFile(ROUTING_LOCK_FILE, "{ not json");
    }, { timeoutMs: 3000 });

    const exists = await readFile(ROUTING_LOCK_FILE, "utf8").catch(() => null);
    assert.equal(exists, "{ not json", "unparseable lock must survive our release");

    await unlink(ROUTING_LOCK_FILE).catch(() => {});
});

// ---- (v) single-process no-regression ---------------------------------------
// A normal single-process save still works: the lock is acquired and released
// without error, and the routing.json is updated.
test("single-process save works without regression", async () => {
    await unlink(ROUTING_LOCK_FILE).catch(() => {});
    await writeFile(join(artifacts, "routing.json"), JSON.stringify(initialRouting));

    const { saveRouting, routingRevision } = await import("../routing.mjs");
    const before = await routingRevision();
    const result = await saveRouting({ roles: { plan: { model: "custom/flash" } } });
    assert.ok(result.roles.plan.model === "custom/flash", "saveRouting updated the routing");
    const after = await routingRevision();
    assert.notEqual(after, before, "revision advanced after save");
});

// ---- (vi) non-file occupant fails fast in the legacy lock path (issue #837) --
// A directory at the lock path is never released by any writer: the legacy
// default path (no fallbackToInProcess) must fail fast with a curated
// `routing-locked` ClientError instead of polling until the acquire deadline.
test("directory occupying the lock path fails fast with routing-locked", async () => {
    await unlink(ROUTING_LOCK_FILE).catch(() => {});
    // Occupy the lock path with a directory (never reaped by any writer).
    await mkdir(ROUTING_LOCK_FILE, { recursive: true });
    try {
        const timeoutMs = 20_000; // far beyond the fail-fast bound we assert
        const startedAt = Date.now();
        await assert.rejects(
            withRoutingLock(async () => "ok", { timeoutMs }),
            (error) => {
                assert.equal(error.code, "routing-locked", "must surface the curated routing-locked code");
                return true;
            }
        );
        const elapsed = Date.now() - startedAt;
        assert.ok(elapsed < 5_000, `expected fail-fast well under the ${timeoutMs}ms deadline, took ${elapsed}ms`);
    } finally {
        await rmdir(ROUTING_LOCK_FILE).catch(() => {});
    }
});

after(async () => {
    await removeTempDir(home);
});

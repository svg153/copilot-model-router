// Issue #823: cross-process lock for ROUTERS_DIR (closes the cross-process half
// of the #182 limitation for routers/).
//
// Scenarios:
//   (i)  two real child processes save a router over the same COPILOT_HOME with
//        the same baseRevision: exactly one lands (200) and the other waits for
//        the lock, re-checks the revision at the commit point and gets 412.
//   (ii) stale-lock recovery — a lock file whose PID is dead must be reaped so
//        the next mutation proceeds without deadlock.
//   (iii) graceful fallback — when the lock file cannot be created for
//        environmental reasons, the mutation still runs (in-process mutex only)
//        and a warn surfaces the degradation.
//
// Cross-process tests spawn real child processes (node:child_process) to get
// genuine OS-level parallelism; the lock design (exclusive-create "wx", PID
// probe, TTL, ownership-checked release) lives in persistence/routing-lock.mjs.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation: set COPILOT_HOME before any import so both routing.mjs and the
// lock modules resolve ROUTERS_DIR to this temp dir.
const home = await mkdtemp(join(tmpdir(), "model-router-823-lock-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({ version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } })
);

const routing = await import("../routing.mjs");
const { withRoutersLock, ROUTERS_LOCK_FILE } = await import("../persistence/routers-lock.mjs");
const { withRoutingLock } = await import("../persistence/routing-lock.mjs");

const stubCatalog = {
    providers: [
        {
            id: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-09T00:00:00.000Z",
};

before(() => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

function routerDoc(name) {
    return {
        version: 1,
        name,
        displayName: name,
        switching: "manual",
        routes: [{ name: "r", models: ["custom/flash"] }],
    };
}

async function exists(path) {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

/**
 * Spawn a child process that saves one router over the shared COPILOT_HOME with
 * the given baseRevision and reports { status } via stdout.
 *
 * @param {string} name
 * @param {string} baseRevision
 * @returns {Promise<{ status: number, code?: string }>}
 */
function spawnWriter(name, baseRevision) {
    return new Promise((resolve, reject) => {
        const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
        const routingUrl = pathToFileURL(join(repoRoot, "model-router", "routing.mjs")).href;
        const script = `
const routing = await import(${JSON.stringify(routingUrl)});
routing.setDefaultCatalogLoader(async () => (${JSON.stringify(stubCatalog)}));
try {
    await routing.saveRouter(${JSON.stringify(routerDoc(name))}, { baseRevision: ${JSON.stringify(baseRevision)} });
    console.log(JSON.stringify({ status: 200 }));
} catch (error) {
    console.log(JSON.stringify({ status: error.status ?? 500, code: error.code }));
}
`;
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
            env: { ...process.env, COPILOT_HOME: home },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error("child timed out after 30s"));
        }, 30_000);
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error(`child exited ${code}: ${stderr}`));
                return;
            }
            const lines = stdout.trim().split("\n");
            try {
                resolve(JSON.parse(lines[lines.length - 1]));
            } catch {
                reject(new Error(`child stdout not JSON: ${stdout}\nstderr: ${stderr}`));
            }
        });
    });
}

// ---- (i) cross-process contention ------------------------------------------
test("two processes with the same baseRevision: one 200 and one 412, no silent clobber", async () => {
    await rm(routing.ROUTERS_DIR, { recursive: true, force: true });
    await rm(ROUTERS_LOCK_FILE, { force: true });
    await routing.saveRouter(routerDoc("alfa"));
    const base = await routing.routersRevision();

    const [r1, r2] = await Promise.all([spawnWriter("beta", base), spawnWriter("gamma", base)]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 412], `expected one 200 and one 412, got ${JSON.stringify([r1, r2])}`);

    const loser = r1.status === 412 ? r1 : r2;
    assert.equal(loser.code, "revision-conflict", "the loser fails the commit-point revision check");
    const names = (await routing.loadRouters()).map((r) => r.name).sort();
    // Which process wins the race is nondeterministic; exactly one router lands.
    const winner = r1.status === 200 ? "beta" : "gamma";
    assert.deepEqual(
        names,
        ["alfa", winner].sort(),
        `exactly the ${winner} write landed and the loser was refused at the commit point, no clobber`
    );
    assert.equal(await exists(ROUTERS_LOCK_FILE), false, "the lock is released after the mutations");
});

// ---- (ii) stale-lock recovery -----------------------------------------------
test("stale lock (dead PID) is reaped without deadlocking the next mutation", async () => {
    await rm(ROUTERS_LOCK_FILE, { force: true });
    const deadPid = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", "console.log(process.pid)"], { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.on("close", () => resolve(parseInt(out.trim(), 10)));
        child.on("error", reject);
    });
    await writeFile(ROUTERS_LOCK_FILE, JSON.stringify({ pid: deadPid, createdAt: Date.now() }));

    const result = await withRoutersLock(async () => "ok");
    assert.equal(result, "ok", "a dead holder must never wedge the routers mutations");
    assert.equal(await exists(ROUTERS_LOCK_FILE), false, "the lock is released after the mutation");
});

// ---- (iii) graceful fallback -------------------------------------------------
test("lock file environmentally unavailable: warns once and proceeds unshared", async () => {
    // A directory at the lock path can never be an exclusive-create lock: the
    // fallback must degrade to the in-process mutex instead of failing or wedging.
    const blockedLock = join(home, "blocked-lock-dir");
    await rm(blockedLock, { recursive: true, force: true });
    await mkdir(blockedLock);

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (msg) => warnings.push(String(msg));
    try {
        const result = await withRoutingLock(async () => "ran-unshared", {
            lockFile: blockedLock,
            fallbackToInProcess: true,
            timeoutMs: 2000,
        });
        assert.equal(result, "ran-unshared", "the mutation runs even when the lock file cannot exist");
    } finally {
        console.warn = originalWarn;
    }
    assert.ok(
        warnings.some((w) => w.includes("unavailable")),
        `the degradation must surface as a warn, got: ${JSON.stringify(warnings)}`
    );
    await rm(blockedLock, { recursive: true, force: true });
});

test("withRoutersLock still serialises within one process (no regression)", async () => {
    await rm(ROUTERS_LOCK_FILE, { force: true });
    const results = await Promise.allSettled([
        withRoutersLock(async () => {
            await new Promise((r) => { setTimeout(r, 50); });
            return "first";
        }),
        withRoutersLock(async () => "second"),
    ]);
    assert.deepEqual(results.map((r) => r.value), ["first", "second"], "the promise-chain order is preserved");
});

after(async () => {
    await removeTempDir(home);
});

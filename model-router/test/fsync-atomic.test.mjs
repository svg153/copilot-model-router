// Issue #164: writeAtomic can flush the tmp file to disk before the rename when
// COPILOT_ROUTER_FSYNC=1. Without the flag the write must stay on the fast path
// (writeFile + rename, no filehandle sync), so the default never pays the extra
// disk round-trip.
//
// The spy sits on FileHandle.prototype.sync — the exact method writeAtomic calls.
// For each sync we record whether the final target already existed at that
// instant: a sync that happens BEFORE the rename sees no target yet (the tmp is
// still a distinct file), so `targetExists: false` on a never-written target is
// direct proof of sync-before-rename.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { writeAtomic } from "../persistence/atomic-write.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const home = await mkdtemp(join(tmpdir(), "model-router-164-fsync-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
const routersDir = join(home, "extensions", "model-router", "routers");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const routing = await import("../routing.mjs");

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
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

// --- spy on FileHandle.prototype.sync ---------------------------------------
// A throwaway handle exposes the prototype writeAtomic's handle.sync() resolves
// against; patching it intercepts every sync made through the module.
const probePath = join(home, "fsync-probe.txt");
const probeHandle = await open(probePath, "w");
const fileHandleProto = Object.getPrototypeOf(probeHandle);
await probeHandle.close();
await unlink(probePath).catch(() => {});

const originalSync = fileHandleProto.sync;
let syncEvents = []; // { targetExists } at the moment of the sync
let watchedTarget = null;
fileHandleProto.sync = function () {
    syncEvents.push({ targetExists: watchedTarget ? existsSync(watchedTarget) : null });
    return originalSync.call(this);
};

before(() => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    fileHandleProto.sync = originalSync;
    delete process.env.COPILOT_ROUTER_FSYNC;
    await removeTempDir(home);
});

function routerDoc(name) {
    return {
        version: 1,
        name,
        switching: "manual",
        routes: [{ name: "r1", models: ["custom/plan"] }],
    };
}

test("the source gates the fsync path behind COPILOT_ROUTER_FSYNC", () => {
    const src = readFileSync(join(here, "..", "persistence", "atomic-write.mjs"), "utf8");
    assert.match(src, /COPILOT_ROUTER_FSYNC/, "the flag is read by writeAtomic");
    assert.match(src, /handle\.sync\(\)/, "the tmp handle is synced before the rename");
});

test("default path (flag absent): the file lands but no sync is requested", async () => {
    delete process.env.COPILOT_ROUTER_FSYNC;
    syncEvents = [];
    const target = join(routersDir, "fsync-off-router.json");
    await routing.saveRouter(routerDoc("fsync-off-router"));
    assert.deepEqual(syncEvents, [], "no filehandle sync on the fast path");
    const raw = await readFile(target, "utf8");
    assert.equal(JSON.parse(raw).name, "fsync-off-router", "the write still lands intact");
});

test("flag = 'true' does not enable fsync (only the exact '1')", async () => {
    process.env.COPILOT_ROUTER_FSYNC = "true";
    syncEvents = [];
    await routing.saveRouter(routerDoc("fsync-strict-router"));
    assert.deepEqual(syncEvents, [], "a non-1 value keeps the fast path");
    delete process.env.COPILOT_ROUTER_FSYNC;
});

test("flag on: exactly one sync runs strictly before the rename", async () => {
    await mkdir(routersDir, { recursive: true });
    process.env.COPILOT_ROUTER_FSYNC = "1";
    syncEvents = [];
    const target = join(routersDir, "fsync-on-router.json");
    watchedTarget = target;
    assert.ok(!existsSync(target), "the target is brand new before the write");
    try {
        // Issue #638: saveRouter now fans out into several atomic writes (the
        // undo-snapshot level files + the router file), so the "exactly one
        // sync per tmp" invariant is asserted on writeAtomic itself; the
        // saveRouter-level smoke below proves the facade still routes through
        // it with every sync strictly before its rename.
        await writeAtomic(target, JSON.stringify(routerDoc("fsync-on-router")));
    } finally {
        watchedTarget = null;
        delete process.env.COPILOT_ROUTER_FSYNC;
    }
    assert.equal(syncEvents.length, 1, "the tmp was synced exactly once");
    assert.equal(
        syncEvents[0].targetExists,
        false,
        "the sync saw no target yet: it happened before the rename moved the tmp onto it"
    );
    assert.ok(existsSync(target), "after the write the target exists");
    const raw = await readFile(target, "utf8");
    assert.equal(JSON.parse(raw).name, "fsync-on-router", "synced content is complete");
});

test("flag on: saveRouter flushes every atomic write before its rename", async () => {
    await mkdir(routersDir, { recursive: true });
    process.env.COPILOT_ROUTER_FSYNC = "1";
    syncEvents = [];
    const target = join(routersDir, "fsync-save-router.json");
    watchedTarget = target;
    try {
        await routing.saveRouter(routerDoc("fsync-save-router"));
    } finally {
        watchedTarget = null;
        delete process.env.COPILOT_ROUTER_FSYNC;
    }
    assert.ok(syncEvents.length >= 1, "the flag-on save flushed at least one tmp");
    assert.ok(
        syncEvents.every((event) => event.targetExists === false),
        "every sync ran strictly before its rename: no target existed yet at sync time"
    );
    assert.ok(existsSync(target), "after the save the target exists");
    const raw = await readFile(target, "utf8");
    assert.equal(JSON.parse(raw).name, "fsync-save-router", "saved content is complete");
});

test("flag on: routing.json saves keep working and no tmp is stranded", async () => {
    process.env.COPILOT_ROUTER_FSYNC = "1";
    try {
        await routing.saveRouting({ roles: { plan: { model: "custom/flash" } } });
    } finally {
        delete process.env.COPILOT_ROUTER_FSYNC;
    }
    const raw = await readFile(join(artifacts, "routing.json"), "utf8");
    assert.equal(JSON.parse(raw).roles.plan.model, "custom/flash", "the fsynced write landed");
    const leftovers = (await readdir(artifacts)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "no stale .tmp files remain");
});

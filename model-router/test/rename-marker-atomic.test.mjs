// Issue #659: RENAME_MARKER written with writeAtomic (tmp + rename) instead of
// raw writeFile. Test verifies undo consistency when a failure is injected
// between the two marker writes (snapshot marker + root mirror).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-659-"));
process.env.COPILOT_HOME = home;
process.env.COPILOT_ROUTER_FS_INJECTION = "1";
delete process.env.COPILOT_ROUTER_FSYNC;

const artifacts = join(home, "extensions", "model-router", "artifacts");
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
const { injectFsFailure, clearInjectedFsFailure } = await import("../routing-persistence.mjs");

const routersDir = routing.ROUTERS_DIR;
const routersBakDir = routing.ROUTERS_BAK_DIR;

const stubCatalog = {
    providers: [
        {
            id: "custom",
            name: "custom",
            models: [
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-08T00:00:00.000Z",
};

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
    await mkdir(routersDir, { recursive: true });
});

after(async () => {
    await removeTempDir(home);
});

const ALFA = {
    version: 1,
    name: "alfa",
    switching: "manual",
    routes: [{ name: "r", models: ["custom/flash"] }],
};

async function reset() {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    await mkdir(routersDir, { recursive: true });
}

async function listOnDisk() {
    try {
        const entries = await readdir(routersDir);
        return entries.filter((f) => f.endsWith(".json")).sort();
    } catch {
        return [];
    }
}

test("RENAME_MARKER usa writeAtomic y undo funciona tras fallo entre las dos escrituras", async () => {
    await reset();
    await routing.saveRouter(ALFA);
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);

    // Rename alfa→beta, but inject failure on the root mirror marker write.
    // writeAtomic calls fsRename(tmp, target), so args[0] is the tmp path like:
    //   <routersBakDir>/.last-rename.<pid>.<ts>.<seq>.tmp
    // The snapshot marker tmp lives in a level subdir (e.g. routersBakDir/level-0/...).
    // We target only the root mirror tmp (directly under routersBakDir, not in a subdir).
    const rootMirrorPrefix = join(routersBakDir, ".last-rename");
    const isRootMirrorTmp = (p) =>
        typeof p === "string" && p.startsWith(rootMirrorPrefix) && p.endsWith(".tmp") &&
        // Not inside a level-* subdirectory (snapshot marker lives there)
        !p.substring(rootMirrorPrefix.length).includes(join("level-"));

    injectFsFailure("rename", isRootMirrorTmp, { code: "EACCES" });

    await assert.rejects(
        () => routing.saveRouter({ ...ALFA, name: "beta" }, { originalName: "alfa" }),
        (err) => err.code === "EACCES"
    );
    clearInjectedFsFailure();

    // The rename itself (commitJournaledRename) succeeded before the marker writes,
    // so beta is on disk and alfa is gone. The snapshot marker exists (first write
    // succeeded), so undo can still read it and restore the original state.
    assert.deepEqual(await listOnDisk(), ["beta.json"]);

    // Undo restores alfa and removes beta.
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name), ["alfa"]);
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
});

test("RENAME_MARKER en snapshot falla y undo restaura desde el snapshot sin marker", async () => {
    await reset();
    await routing.saveRouter(ALFA);

    // Inject failure on the snapshot marker write (first writeAtomic call).
    // Snapshot marker tmp lives inside a level subdir under routersBakDir.
    // Level dirs use prefix "undo-" (e.g. undo-1, undo-2, ...).
    const isSnapshotMarkerTmp = (p) =>
        typeof p === "string" && p.includes(routersBakDir) && p.includes("undo-") &&
        p.includes(".last-rename") && p.endsWith(".tmp");

    injectFsFailure("rename", isSnapshotMarkerTmp, { code: "ENOSPC" });

    await assert.rejects(
        () => routing.saveRouter({ ...ALFA, name: "beta" }, { originalName: "alfa" }),
        (err) => err.code === "ENOSPC"
    );
    clearInjectedFsFailure();

    // The rename succeeded (commitJournaledRename ran before the marker writes),
    // so beta is on disk and alfa is gone. The snapshot dir has alfa's state but
    // no marker file (the write failed).
    assert.deepEqual(await listOnDisk(), ["beta.json"]);

    // Undo restores from the snapshot (which has alfa), so alfa comes back.
    // Without a marker, undo doesn't know it was a rename, but it still restores
    // the snapshot files, effectively undoing the rename by restoring the old state.
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name), ["alfa"]);
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
});

test("RENAME_MARKER atómico: sin tmp huérfanos tras fallo", async () => {
    await reset();
    await routing.saveRouter(ALFA);

    // Target the root mirror marker's tmp rename step.
    const rootMirrorPrefix = join(routersBakDir, ".last-rename");
    const isRootMirrorTmp = (p) =>
        typeof p === "string" && p.startsWith(rootMirrorPrefix) && p.endsWith(".tmp") &&
        !p.substring(rootMirrorPrefix.length).includes(join("level-"));

    injectFsFailure("rename", isRootMirrorTmp, { code: "EACCES" });

    await assert.rejects(
        () => routing.saveRouter({ ...ALFA, name: "gamma" }, { originalName: "alfa" }),
        (err) => err.code === "EACCES"
    );
    clearInjectedFsFailure();

    // writeAtomic's finally block should have cleaned up its tmp file.
    // Check that no .tmp files are stranded in routersBakDir.
    let bakFiles = [];
    try {
        bakFiles = await readdir(routersBakDir);
    } catch {
        // Directory might not exist if mkdir failed, that's fine.
    }
    const tmpFiles = bakFiles.filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(tmpFiles, [], "no .tmp files stranded after failed marker write");
});
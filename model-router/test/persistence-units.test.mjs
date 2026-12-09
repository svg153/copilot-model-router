// Issue #602: direct unit tests for the persistence leaf modules
// (persistence/router-files.mjs, persistence/routers-lock.mjs,
// persistence/tmp-gc.mjs). Before this suite the three modules had zero
// direct references under model-router/test/** — routing-tmp-gc.test.mjs
// only exercised tmp-gc through the routing.mjs facade.
//
// Isolation follows the suite convention: COPILOT_HOME is set BEFORE the
// dynamic imports so ROUTERS_DIR/ARTIFACT_DIR resolve to a disposable temp
// home. Everything is deterministic: tmp ages are encoded in the writeAtomic
// name scheme (base36 timestamps), the lock tests drive the promise chain
// with a manual gate (no wall-clock sleeps), and env overrides are restored
// in finally blocks.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, describe } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-602-persistence-"));
// Issue #235: register teardown immediately after creating the temp dir so it
// always runs, even if an import or an assert in the middle throws.
after(async () => {
    delete process.env.COPILOT_HOME;
    delete process.env.COPILOT_ROUTER_TMP_GC_MS;
    await removeTempDir(home);
});
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const { readRouterFiles, fingerprintFiles, routersRevision, loadRouters } =
    await import("../persistence/router-files.mjs");
const { withRoutersLock } = await import("../persistence/routers-lock.mjs");
const { gcOrphanedTmpFiles } = await import("../persistence/tmp-gc.mjs");

const routersDir = join(home, "extensions", "model-router", "routers");

// A pid guaranteed to differ from ours (the GC never reclaims files carrying
// the current pid), so "foreign" and "own" tmps never collide.
const FOREIGN_PID = process.pid + 1;

const oldTs = () => (Date.now() - 999_999).toString(36); // clearly past
const nowTs = () => Date.now().toString(36);
const agedTs = (ms) => (Date.now() - ms).toString(36); // ts `ms` old
const futureTs = (ms) => (Date.now() + ms).toString(36); // ts `ms` in the future

async function scratchDir(name) {
    const dir = join(home, "scratch", name);
    await mkdir(dir, { recursive: true });
    return dir;
}
async function touch(dir, file, content = "stale") {
    await writeFile(join(dir, file), content, "utf8");
}
async function list(dir) {
    return (await readdir(dir)).sort();
}

describe("routers-lock (persistence/routers-lock.mjs)", () => {
    test("serialises two acquisitions: the second task starts only after the first settles", async () => {
        // Manual gate instead of a timer: the first task parks on `gate`, so
        // the only way the second task can run is the lock releasing it.
        let releaseFirst;
        const gate = new Promise((resolve) => { releaseFirst = resolve; });
        const order = [];
        const first = withRoutersLock(async () => {
            order.push("first:start");
            await gate;
            order.push("first:end");
            return "first-result";
        });
        const second = withRoutersLock(async () => {
            order.push("second:start");
            order.push("second:end");
            return "second-result";
        });
        // The cross-process lock acquisition (#823) adds async turns before the
        // task starts, so poll until the first task actually begins instead of
        // assuming one event-loop turn is enough. If the lock did NOT serialise,
        // "second:start" would already be in `order` by then.
        try {
            const deadline = Date.now() + 5_000;
            while (!order.includes("first:start") && Date.now() < deadline) {
                await new Promise((resolve) => { setImmediate(resolve); });
            }
            assert.deepEqual(order, ["first:start"], "the second acquisition must wait for the first");
            releaseFirst();
            assert.equal(await first, "first-result");
            assert.equal(await second, "second-result");
            assert.deepEqual(order, ["first:start", "first:end", "second:start", "second:end"]);
        } finally {
            releaseFirst(); // a failed assertion must never wedge the chain
        }
    });

    test("a rejected task does not wedge the chain; callers still see the rejection", async () => {
        // Sync throw inside the task.
        await assert.rejects(withRoutersLock(() => { throw new Error("boom-sync-602"); }), /boom-sync-602/);
        // Async rejection.
        await assert.rejects(
            withRoutersLock(async () => { throw new Error("boom-async-602"); }),
            /boom-async-602/
        );
        // The chain keeps serving after both failures.
        assert.equal(await withRoutersLock(async () => "after-failures"), "after-failures");
    });

    test("resolves with the task outcome (sync value and async value)", async () => {
        assert.equal(await withRoutersLock(() => 42), 42);
        assert.deepEqual(await withRoutersLock(async () => ({ ok: true })), { ok: true });
    });

    test("queued acquisitions run in submission order (FIFO)", async () => {
        const order = [];
        const runs = [1, 2, 3].map((n) =>
            withRoutersLock(async () => {
                order.push(n);
                return n;
            })
        );
        assert.deepEqual(await Promise.all(runs), [1, 2, 3]);
        assert.deepEqual(order, [1, 2, 3]);
    });
});

describe("tmp-gc (persistence/tmp-gc.mjs)", () => {
    test("reclaims an orphaned tmp from another pid aged past the threshold", async () => {
        const dir = await scratchDir("gc-old-orphan");
        await touch(dir, `alpha.json.${FOREIGN_PID}.${oldTs()}.0.tmp`);
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 1);
        assert.deepEqual(await list(dir), []);
    });

    test("keeps a fresh tmp from another pid (in-flight write)", async () => {
        const dir = await scratchDir("gc-fresh");
        await touch(dir, `recent.json.${FOREIGN_PID}.${nowTs()}.0.tmp`);
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 0);
        assert.equal((await list(dir)).length, 1);
    });

    test("never touches tmp files carrying our own pid, however old", async () => {
        const dir = await scratchDir("gc-own-pid");
        await touch(dir, `mine.json.${process.pid}.${oldTs()}.0.tmp`);
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 0);
        assert.equal((await list(dir)).length, 1);
    });

    test("ignores files that do not follow the writeAtomic naming scheme", async () => {
        const dir = await scratchDir("gc-scheme");
        await touch(dir, "weird.tmp");
        await touch(dir, "keep-me.json.tmp"); // too few dotted parts to parse
        await touch(dir, ".rename-abc123"); // rename journal, not a .tmp
        await touch(dir, "real-router.json"); // legitimate router file
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 0);
        const remaining = await list(dir);
        assert.deepEqual(remaining, [".rename-abc123", "keep-me.json.tmp", "real-router.json", "weird.tmp"]);
    });

    test("keeps tmps whose pid/ts parts are malformed (non-numeric pid, zero ts)", async () => {
        const dir = await scratchDir("gc-malformed");
        await touch(dir, `bad.json.notapid.${nowTs()}.0.tmp`); // pid part not numeric
        await touch(dir, `zero.json.${FOREIGN_PID}.0.y.tmp`); // ts parses to 0 (invalid)
        await touch(dir, `ok.json.${FOREIGN_PID}.${oldTs()}.0.tmp`); // a real orphan, for contrast
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 1, "only the well-formed aged orphan is reclaimed");
        const remaining = await list(dir);
        assert.ok(remaining.some((n) => n.startsWith("bad.json.")));
        assert.ok(remaining.some((n) => n.startsWith("zero.json.")));
    });

    test("COPILOT_ROUTER_TMP_GC_MS=0 is clamped to the floor: in-flight kept, aged reclaimed", async () => {
        const dir = await scratchDir("gc-floor");
        process.env.COPILOT_ROUTER_TMP_GC_MS = "0";
        try {
            await touch(dir, `fresh.json.${FOREIGN_PID}.${nowTs()}.0.tmp`); // inside the 1s floor
            await touch(dir, `past.json.${FOREIGN_PID}.${agedTs(5_000)}.0.tmp`); // past the floor
            const { removed } = await gcOrphanedTmpFiles(dir);
            assert.equal(removed, 1);
            const remaining = await list(dir);
            assert.ok(remaining.some((n) => n.startsWith("fresh.json.")), "tmp en vuelo no debe borrarse");
            assert.ok(!remaining.some((n) => n.startsWith("past.json.")), "tmp pasado el suelo si se recluye");
        } finally {
            delete process.env.COPILOT_ROUTER_TMP_GC_MS;
        }
    });

    test("a garbage threshold override falls back to the default 120s", async () => {
        const dir = await scratchDir("gc-garbage-threshold");
        process.env.COPILOT_ROUTER_TMP_GC_MS = "not-a-number";
        try {
            // 5s old: under the 120s default, so kept (a 0-threshold run would eat it).
            await touch(dir, `recentish.json.${FOREIGN_PID}.${agedTs(5_000)}.0.tmp`);
            // 200s old: past the default threshold, reclaimed.
            await touch(dir, `stale.json.${FOREIGN_PID}.${agedTs(200_000)}.0.tmp`);
            const { removed } = await gcOrphanedTmpFiles(dir);
            assert.equal(removed, 1);
            const remaining = await list(dir);
            assert.ok(remaining.some((n) => n.startsWith("recentish.json.")));
            assert.ok(!remaining.some((n) => n.startsWith("stale.json.")));
        } finally {
            delete process.env.COPILOT_ROUTER_TMP_GC_MS;
        }
    });

    test("reclaims a clearly-future ts beyond the skew tolerance (issue #212)", async () => {
        const dir = await scratchDir("gc-future-orphan");
        await touch(dir, `future.json.${FOREIGN_PID}.${futureTs(999_999)}.0.tmp`);
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 1);
        assert.deepEqual(await list(dir), []);
    });

    test("keeps a future ts within the skew tolerance (writer clock slightly ahead)", async () => {
        const dir = await scratchDir("gc-future-skew");
        await touch(dir, `skew.json.${FOREIGN_PID}.${futureTs(500)}.0.tmp`);
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 0);
        assert.equal((await list(dir)).length, 1);
    });

    test("returns zero for a missing directory without throwing", async () => {
        const missing = join(home, "scratch", "does-not-exist-602");
        const result = await gcOrphanedTmpFiles(missing);
        assert.deepEqual(result, { removed: 0 });
    });

    test("counts only successful unlinks (a directory matching the scheme stays)", async () => {
        const dir = await scratchDir("gc-failed-unlink");
        // A DIRECTORY (not a file) whose name parses as an aged foreign tmp:
        // readdir lists it and parseTmpName accepts it, but unlink fails.
        const blockerName = `locked.json.${FOREIGN_PID}.${oldTs()}.1.tmp`;
        await mkdir(join(dir, blockerName), { recursive: true });
        await touch(dir, `gone.json.${FOREIGN_PID}.${oldTs()}.2.tmp`);
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 1, "solo el unlink con éxito debe contar");
        const remaining = await list(dir);
        assert.ok(remaining.includes(blockerName), "el directorio inamovible permanece");
        assert.ok(!remaining.some((n) => n.startsWith("gone.json.")));
    });

    test("mixed directory: reclaims exactly the eligible orphans", async () => {
        const dir = await scratchDir("gc-mixed");
        await touch(dir, `old.json.${FOREIGN_PID}.${oldTs()}.0.tmp`); // reclaim
        await touch(dir, `fresh.json.${FOREIGN_PID}.${nowTs()}.0.tmp`); // keep (in flight)
        await touch(dir, `own.json.${process.pid}.${oldTs()}.0.tmp`); // keep (our pid)
        await touch(dir, "plain.tmp"); // keep (not the scheme)
        const { removed } = await gcOrphanedTmpFiles(dir);
        assert.equal(removed, 1, "solo el huerfano elegible se recluye");
        const remaining = await list(dir);
        assert.equal(remaining.length, 3);
        assert.ok(remaining.some((n) => n.startsWith("fresh.json.")), "tmp en vuelo se conserva");
        assert.ok(remaining.some((n) => n.startsWith("own.json.")), "tmp propio se conserva");
        assert.ok(remaining.includes("plain.tmp"), "tmp fuera del esquema se conserva");
        assert.ok(!remaining.some((n) => n.startsWith("old.json.")), "el huerfano antiguo se reclaima");
    });
});

describe("router-files (persistence/router-files.mjs)", () => {
    test("readRouterFiles returns an empty map for a missing directory", async () => {
        const missing = join(home, "scratch", "missing-602");
        assert.deepEqual(await readRouterFiles(missing), {});
    });

    test("readRouterFiles reads only .json files, sorted by filename", async () => {
        const dir = await scratchDir("rf-json-only");
        await touch(dir, "b.json", "B");
        await touch(dir, "a.json", "A");
        await touch(dir, "notes.txt", "ignored");
        await touch(dir, "leftover.json.123.abc.def.tmp", "ignored");
        const files = await readRouterFiles(dir);
        assert.deepEqual(Object.keys(files), ["a.json", "b.json"]);
        assert.equal(files["a.json"], "A");
        assert.equal(files["b.json"], "B");
    });

    test("readRouterFiles skips unreadable .json entries instead of failing the whole read", async () => {
        const dir = await scratchDir("rf-unreadable");
        await touch(dir, "good.json", "{}");
        // A directory named *.json: readFile throws (EISDIR/EPERM), the read
        // must skip it and keep the rest of the directory working.
        await mkdir(join(dir, "broken.json"), { recursive: true });
        const files = await readRouterFiles(dir);
        assert.deepEqual(Object.keys(files), ["good.json"]);
    });

    test("fingerprintFiles returns 'absent' for an empty set", () => {
        assert.equal(fingerprintFiles({}), "absent");
    });

    test("fingerprintFiles is deterministic and a 16-hex digest", () => {
        const files = { "r1.json": JSON.stringify({ name: "uno" }), "r2.json": "{}" };
        const fp = fingerprintFiles(files);
        assert.match(fp, /^[0-9a-f]{16}$/);
        assert.equal(fingerprintFiles(files), fp);
        assert.equal(fingerprintFiles({ ...files }), fp); // same entries, same fp
    });

    test("fingerprintFiles changes when any content or filename changes", () => {
        const base = { "r1.json": '{"name":"uno"}' };
        const fp = fingerprintFiles(base);
        assert.notEqual(fingerprintFiles({ "r1.json": '{"name":"dos"}' }), fp);
        assert.notEqual(fingerprintFiles({ "r2.json": '{"name":"uno"}' }), fp);
    });

    // Order matters below: the three following tests share ROUTERS_DIR, and
    // node:test runs tests sequentially in declaration order. The first two
    // run while the directory is still missing; the third creates it.
    test("loadRouters returns [] while ROUTERS_DIR is missing", async () => {
        assert.deepEqual(await loadRouters(), []);
    });

    test("routersRevision is 'absent' while ROUTERS_DIR is missing", async () => {
        assert.equal(await routersRevision(), "absent");
    });

    test("routersRevision changes when a router file appears and is stable for identical content", async () => {
        await mkdir(routersDir, { recursive: true });
        const absent = await routersRevision();
        assert.equal(absent, "absent");
        await touch(routersDir, "revision-probe.json", '{"name":"probe","routes":[{"name":"r1","models":["custom/plan"]}]}');
        const first = await routersRevision();
        assert.match(first, /^[0-9a-f]{16}$/);
        assert.notEqual(first, absent);
        // Same content rewritten: fingerprint must not drift.
        await touch(routersDir, "revision-probe.json", '{"name":"probe","routes":[{"name":"r1","models":["custom/plan"]}]}');
        assert.equal(await routersRevision(), first);
        // Changed content: fingerprint changes.
        await touch(routersDir, "revision-probe.json", '{"name":"probe","routes":[{"name":"r1","models":["custom/other"]}]}');
        assert.notEqual(await routersRevision(), first);
        await rm(join(routersDir, "revision-probe.json"), { force: true });
    });

    test("loadRouters loads valid definitions and skips broken or structurally invalid files", async () => {
        await mkdir(routersDir, { recursive: true });
        await touch(
            routersDir,
            "good.json",
            JSON.stringify({ name: "bueno", routes: [{ name: "ruta-a", models: ["custom/plan"] }] })
        );
        await touch(routersDir, "broken.json", "{ not json at all");
        await touch(routersDir, "noroutes.json", JSON.stringify({ name: "sin-rutas", routes: [] }));
        await touch(routersDir, "wrong-version.json", JSON.stringify({ version: 2, name: "v2", routes: [{ name: "r1", models: ["custom/plan"] }] }));
        const routers = await loadRouters();
        assert.equal(routers.length, 1, "solo el router válido carga; el resto se omite");
        const [only] = routers;
        assert.equal(only.name, "bueno");
        assert.equal(only.switching, "manual"); // default applied
        assert.equal(only.routes.length, 1);
        assert.equal(only.routes[0].name, "ruta-a");
        // strictModels off: model ids are kept as written even though the
        // catalog loader is disarmed in this test process.
        assert.deepEqual(only.routes[0].models, ["custom/plan"]);
    });
});

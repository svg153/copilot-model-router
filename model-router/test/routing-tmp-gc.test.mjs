// Issue #179: GC de ficheros *.tmp huérfanos en ROUTERS_DIR.
//
// writeAtomic (routing-persistence.mjs) escribe en un tmp único
// `${target}.${pid}.${ts}.${seq}.tmp` y lo renombra al destino. Si el proceso
// muere entre el write y el rename, el tmp queda huérfano para siempre. El
// reconcile (arranque y cada mutación) debe reclamarlos, sin tocar nunca los
// tmp recientes ni los del propio proceso (podrían estar en vuelo).
//
// Aislamiento igual que el resto de la suite: COPILOT_HOME se fija ANTES del
// import dinámico para que ROUTERS_DIR resuelva a un directorio desechable.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const home = await mkdtemp(join(tmpdir(), "model-router-tmpgc-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const routing = await import("../routing.mjs");

const oldTs = () => (Date.now() - 999_999).toString(36); // claramente pasado
const nowTs = () => Date.now().toString(36);

// Directorio aislado por test: evita que el contador `removed` acumule ficheros
// de otros casos y que el umbral 0 reborre tmp dejados a propósito más arriba.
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

after(async () => {
    delete process.env.COPILOT_ROUTER_TMP_GC_MS;
    await rm(home, { recursive: true, force: true });
});

test("elimina tmp huérfanos de otros PIDs ya antiguos", async () => {
    const dir = await scratchDir("orphans");
    await touch(dir, `alpha.json.999999.${oldTs()}.0.tmp`);
    const { removed } = await routing.gcOrphanedTmpFiles(dir);
    assert.equal(removed, 1);
    assert.deepEqual(await list(dir), []);
});

test("conserva tmp recientes de otros PIDs (escritura en vuelo)", async () => {
    const dir = await scratchDir("recent");
    await touch(dir, `recent.json.999998.${nowTs()}.0.tmp`);
    const { removed } = await routing.gcOrphanedTmpFiles(dir);
    assert.equal(removed, 0);
    assert.equal((await list(dir)).length, 1);
});

test("nunca toca los tmp del propio proceso, aunque parezcan antiguos", async () => {
    const dir = await scratchDir("own");
    await touch(dir, `mine.json.${process.pid}.${oldTs()}.0.tmp`);
    const { removed } = await routing.gcOrphanedTmpFiles(dir);
    assert.equal(removed, 0);
    assert.equal((await list(dir)).length, 1);
});

test("ignora ficheros que no siguen el esquema writeAtomic", async () => {
    const dir = await scratchDir("scheme");
    await touch(dir, "weird.tmp");
    await touch(dir, "keep-me.json.tmp"); // sin pid/ts/seq numéricos válidos
    await touch(dir, ".rename-abc123"); // journal de renombrado, no .tmp
    await touch(dir, "real-router.json"); // router legítimo
    const { removed } = await routing.gcOrphanedTmpFiles(dir);
    assert.equal(removed, 0);
    const remaining = await list(dir);
    assert.ok(remaining.includes("weird.tmp"));
    assert.ok(remaining.includes("keep-me.json.tmp"));
    assert.ok(remaining.includes(".rename-abc123"));
    assert.ok(remaining.includes("real-router.json"));
});

test("COPILOT_ROUTER_TMP_GC_MS=0 recluta también los tmp recientes de otros PIDs", async () => {
    const dir = await scratchDir("zero");
    process.env.COPILOT_ROUTER_TMP_GC_MS = "0";
    await touch(dir, `fast.json.999997.${nowTs()}.0.tmp`);
    await touch(dir, `ownfast.json.${process.pid}.${nowTs()}.0.tmp`);
    const { removed } = await routing.gcOrphanedTmpFiles(dir);
    // El de otro pid cuenta como huérfano con umbral 0; el propio se preserva.
    assert.equal(removed, 1);
    const remaining = await list(dir);
    assert.equal(remaining.length, 1);
    assert.ok(remaining[0].startsWith("ownfast.json."));
    delete process.env.COPILOT_ROUTER_TMP_GC_MS;
});

test("reconcileRouters (arranque) ejecuta el GC de tmp huérfanos en ROUTERS_DIR", async () => {
    const dir = routing.ROUTERS_DIR;
    await mkdir(dir, { recursive: true });
    await touch(dir, `zombie.json.999996.${oldTs()}.0.tmp`);
    await touch(
        dir,
        "keep.json",
        JSON.stringify({ name: "keep", model: "custom/keep", effortLevel: "low" })
    );
    const result = await routing.reconcileRouters();
    const remaining = await list(dir);
    assert.ok(!remaining.some((n) => n.startsWith("zombie.json.") && n.endsWith(".tmp")));
    assert.ok(remaining.includes("keep.json"));
    assert.ok(Array.isArray(result.routers));
    assert.equal(typeof result.revision, "string");
});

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
// Issue #235: el hook de limpieza se registra inmediatamente despues de crear el
// directorio temporal (no al final del fichero), para que se borre siempre, incluso
// si el import del modulo o un assert intermedio lanzan.
after(async () => {
    delete process.env.COPILOT_ROUTER_TMP_GC_MS;
    await rm(home, { recursive: true, force: true });
});
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const routing = await import("../routing.mjs");

const oldTs = () => (Date.now() - 999_999).toString(36); // claramente pasado
const nowTs = () => Date.now().toString(36);
const agedTs = (ms) => (Date.now() - ms).toString(36); // ts con `ms` de antigüedad
const futureTs = (ms) => (Date.now() + ms).toString(36); // ts `ms` en el futuro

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

// Issue #193: COPILOT_ROUTER_TMP_GC_MS=0 ya no recluye un tmp recien escrito por
// otro proceso. El suelo TMP_GC_MIN_AGE_MS (1s) protege un tmp en vuelo cuyo
// timestamp cae dentro de esa ventana (la race del review del PR #190). Un tmp
// claramente mas viejo que el suelo si se recluye, manteniendo el override util.
test("suelo minimo: umbral 0 no recluye tmp en vuelo, si tmp pasados", async () => {
    const dir = await scratchDir("zero");
    process.env.COPILOT_ROUTER_TMP_GC_MS = "0";
    try {
        await touch(dir, `fresh.json.999997.${nowTs()}.0.tmp`); // en vuelo (dentro del suelo)
        await touch(dir, `past.json.999996.${agedTs(5000)}.0.tmp`); // pasado el suelo
        await touch(dir, `ownfresh.json.${process.pid}.${nowTs()}.0.tmp`); // propio, siempre intacto
        const { removed } = await routing.gcOrphanedTmpFiles(dir);
        // Solo el tmp extranjero ya envejecido cuenta; el en vuelo y el propio se conservan.
        assert.equal(removed, 1);
        const remaining = await list(dir);
        assert.ok(remaining.some((n) => n.startsWith("fresh.json.")), "tmp en vuelo no debe borrarse");
        assert.ok(remaining.some((n) => n.startsWith("ownfresh.json.")), "tmp propio no debe borrarse");
        assert.ok(!remaining.some((n) => n.startsWith("past.json.")), "tmp pasado el suelo si se recluye");
    } finally {
        // Issue #235: la variable se borra tambien si un assert lanza; si no, el '0'
        // hereda umbral cero a los tests siguientes y un fallo se vuelve cascada.
        delete process.env.COPILOT_ROUTER_TMP_GC_MS;
    }
});

// Issue #212: un ts futuro produce edad negativa (now - ts) y el tmp nunca
// envejece, quedando como residuo permanente. Con un skew tolerado (5s), un ts
// claramente futuro se trata como huerfano y se recluye tras el floor; un ts
// dentro del skew se conserva (reloj del escritor ligeramente adelantado).
test("#212 tmp con ts futuro (mas alla del skew) se reclama", async () => {
    const dir = await scratchDir("future-orphan");
    // Umbral bajo pero respetando el floor: el huerfano futuro debe reclamarse.
    process.env.COPILOT_ROUTER_TMP_GC_MS = "0";
    try {
        await touch(dir, `future.json.999989.${futureTs(999_999)}.0.tmp`);
        const { removed } = await routing.gcOrphanedTmpFiles(dir);
        assert.equal(removed, 1, "el tmp con ts futuro debe reclamarse");
        assert.deepEqual(await list(dir), []);
    } finally {
        delete process.env.COPILOT_ROUTER_TMP_GC_MS;
    }
});

test("#212 tmp con ts futuro tambien se reclama con el umbral por defecto", async () => {
    const dir = await scratchDir("future-orphan-default");
    // Sin override: umbral por defecto 120s. Antes del fix el ts futuro jamas
    // envejecia; ahora debe reclamarse igualmente.
    await touch(dir, `futuredef.json.999988.${futureTs(9_999_999)}.0.tmp`);
    const { removed } = await routing.gcOrphanedTmpFiles(dir);
    assert.equal(removed, 1);
    assert.deepEqual(await list(dir), []);
});

test("#212 ts futuro dentro del skew NO se toca", async () => {
    const dir = await scratchDir("future-skew");
    process.env.COPILOT_ROUTER_TMP_GC_MS = "0";
    try {
        // +500ms: reloj del escritor ligeramente adelantado; se conserva como en vuelo.
        await touch(dir, `skew.json.999987.${futureTs(500)}.0.tmp`);
        const { removed } = await routing.gcOrphanedTmpFiles(dir);
        assert.equal(removed, 0, "un ts dentro del skew no debe reclamarse");
        assert.equal((await list(dir)).length, 1);
    } finally {
        delete process.env.COPILOT_ROUTER_TMP_GC_MS;
    }
});

test("#212 no regresion: ts viejo normal se reclama", async () => {
    const dir = await scratchDir("future-normal");
    process.env.COPILOT_ROUTER_TMP_GC_MS = "0";
    try {
        await touch(dir, `normal.json.999986.${agedTs(50_000)}.0.tmp`);
        const { removed } = await routing.gcOrphanedTmpFiles(dir);
        assert.equal(removed, 1);
        assert.deepEqual(await list(dir), []);
    } finally {
        delete process.env.COPILOT_ROUTER_TMP_GC_MS;
    }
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

// Issue #192 (defecto 1): routing.json se escribe de forma atómica en ARTIFACT_DIR,
// así que un tmp huérfano de ese directorio (no solo de ROUTERS_DIR) debe
// reclamarse también en el reconcile de arranque.
test("reconcileRouters reclama también los tmp huérfanos de ARTIFACT_DIR", async () => {
    const dir = routing.ARTIFACT_DIR;
    await mkdir(dir, { recursive: true });
    const orphan = `routing.json.999993.${oldTs()}.7.tmp`;
    await touch(dir, orphan);
    await touch(dir, "routing.json.bak", "{}"); // un bak legítimo no debe borrarse
    const result = await routing.reconcileRouters();
    const remaining = await list(dir);
    assert.ok(!remaining.includes(orphan), "el tmp huérfano de ARTIFACT_DIR debería reclamarse");
    assert.ok(remaining.includes("routing.json.bak"), "el .bak no debe tocarse");
    assert.ok(Array.isArray(result.routers));
});

// Issue #192 (defecto 2): `removed` no debe contar los unlink que fallan. Un
// directorio cuyo nombre encaja en el esquema writeAtomic se lista y parsea como
// candidato, pero unlink() lanza (EISDIR/EPERM), de modo que el GC debe informarlo
// como 0 reclamos y dejarlo intacto.
test("removed solo cuenta los unlink que tienen éxito (fallo de unlink no suma)", async () => {
    const dir = await scratchDir("failed-unlink");
    // Directorio (no fichero) con nombre writeAtomic antiguo y de otro PID.
    const blockerName = `locked.json.999992.${oldTs()}.1.tmp`;
    await mkdir(join(dir, blockerName), { recursive: true });
    // Un fichero huérfano real, reclamable, para confirmar que sí cuenta.
    await touch(dir, `gone.json.999991.${oldTs()}.2.tmp`);
    const { removed } = await routing.gcOrphanedTmpFiles(dir);
    assert.equal(removed, 1, "solo el unlink con éxito debe contar");
    const remaining = await list(dir);
    assert.ok(remaining.includes(blockerName), "el directorio inamovible permanece");
    assert.ok(!remaining.some((n) => n.startsWith("gone.json.")));
});


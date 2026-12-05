// Regresión issue #215: carrera cosmética de la caché de profundidad de undo.
//
// `routersUndoDepth` decide cachear cuando `cachedUndoDepth === null` y asigna el
// resultado DESPUES del `await readLevels()`. Como el escaneo es asíncrono, una
// mutación concurrente (snapshot/drop/undo/reconcile) puede llamar a
// `invalidateUndoDepthCache` justo entre la lectura de la decisión y la asignación,
// de modo que la asignación fijaría una profundidad previa, por debajo de la real.
//
// Fix: un epoch de mutaciones (`undoDepthEpoch`) que sube en cada invalidación.
// `routersUndoDepth` captura el epoch antes de escanear y solo fija la caché si el
// epoch no cambió durante el escaneo; si cambió, descarta el valor rancio y re-escanea.
// Con el epoch fijo tras la última mutación, el escaneo converge con la pila real.
//
// Aislamiento igual que routers-undo-depth-cache.test.mjs: COPILOT_HOME se fija ANTES
// del import para que paths.mjs resuelva routers.bak a un directorio desechable. Cada
// archivo de test corre en su propio proceso con `node --test`, así que el estado del
// módulo (`cachedUndoDepth` / `undoDepthEpoch`) es exclusivo de este fichero.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-undorace-"));
process.env.COPILOT_HOME = home;

// Instancia viva del módulo (singleton compartido con routing-persistence/routing).
const undoStack = await import("../persistence/undo-stack.mjs");
const { ROUTERS_DIR, ROUTERS_BAK_DIR } = await import("../persistence/paths.mjs");

const { routersUndoDepth, readLevels, snapshotRouters, invalidateUndoDepthCache, undoDepthScanStats, resetUndoDepthStats } =
    undoStack;

function routerDoc(name) {
    return `${JSON.stringify(
        { version: 1, name, displayName: name, switching: "manual", routes: [{ name: "r", models: ["custom/flash"] }] },
        null,
        2
    )}\n`;
}

before(async () => {
    await mkdir(ROUTERS_DIR, { recursive: true });
});

after(async () => {
    await removeTempDir(home);
});

async function resetDisk() {
    await rm(ROUTERS_DIR, { recursive: true, force: true });
    await rm(ROUTERS_BAK_DIR, { recursive: true, force: true });
    await mkdir(ROUTERS_DIR, { recursive: true });
}

// Añade un nivel de snapshot directamente en disco, sin pasar por el módulo: modela
// una mutación que cambia la pila por fuera del escaneo en vuelo.
async function addLevel(id) {
    const dir = join(ROUTERS_BAK_DIR, `undo-${id}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "seed.json"), routerDoc("seed"), "utf8");
    await writeFile(join(dir, ".meta"), JSON.stringify({ kind: "save", timestamp: "2026-12-01T00:00:00.000Z" }), "utf8");
}

test("una invalidación durante el escaneo en vuelo fuerza un re-escaneo y no fija el valor rancio (#215)", async () => {
    await resetDisk();
    await addLevel(1); // pila real: 1 nivel
    resetUndoDepthStats(); // caché vacía, epoch avanza

    // El escaneo queda suspendido en su primer await (ya cuenta 1 scan) porque readLevels
    // hace IO; el control vuelve al test de forma síncrona.
    const inFlight = routersUndoDepth();
    assert.equal(undoDepthScanStats().scans, 1, "el escaneo arrancó y quedó suspendido en su primer await");

    // Invalidación síncrona, ANTES de cualquier await del test: cae de forma determinista
    // mientras el escaneo sigue en vuelo (readLevels aún no ha resuelto). Simula el
    // invalidateUndoDepthCache() que snapshot/drop/undo/reconcile disparan a mitad del
    // escaneo. El guard debe descartar el resultado interrumpido y re-escanear en vez de
    // fijar el valor leído antes de la invalidación.
    invalidateUndoDepthCache();

    const observed = await inFlight;
    // Se lee el contador AHORA, sin invocar readLevels por fuera (eso inflaría el conteo).
    const scansAfterGuard = undoDepthScanStats().scans;
    const cachedAfterGuard = undoDepthScanStats().cached;

    // Con el fix, la invalidación a mitad de escaneo fuerza un SEGUNDO escaneo estable;
    // sin él, el resultado interrumpido se fijaría tras un único escaneo (scans === 1).
    assert.equal(scansAfterGuard, 2, "el cambio de epoch durante el escaneo provocó exactamente un re-escaneo");
    assert.equal(observed, 1, "el valor devuelto proviene del escaneo estable (la pila sigue en 1 nivel)");
    assert.equal(cachedAfterGuard, 1, "la caché fijada es la del escaneo estable, no un resultado rancio");
});

test("una snapshot concurrente que invalida la caché deja la profundidad auto-curada a la real (#215)", async () => {
    await resetDisk();
    // Dos routers para que el primer snapshot empuje nivel y el segundo añada otro.
    await writeFile(join(ROUTERS_DIR, "a.json"), routerDoc("a"), "utf8");
    await writeFile(join(ROUTERS_DIR, "b.json"), routerDoc("b"), "utf8");
    await snapshotRouters("save"); // undo-1
    resetUndoDepthStats();

    await writeFile(join(ROUTERS_DIR, "c.json"), routerDoc("c"), "utf8");

    // Un lector queda en vuelo mientras una mutación real de snapshot empuja un nivel
    // nuevo e invalida la caché, exactamente como /routers lo haría bajo el lock. El
    // orden exacto del commit frente a la invalidación depende del entrelazado de IO,
    // así que la invariante comprobable es la del criterio 1: una vez completada la
    // mutación, ninguna lectura de profundidad queda por debajo de la pila real.
    const scan = routersUndoDepth();
    const snap = snapshotRouters("save");
    const [observed, mutatedDir] = await Promise.all([scan, snap]);

    assert.ok(mutatedDir, "la mutación concurrente empujó un nivel nuevo");
    const truth = (await readLevels()).length;
    assert.ok(observed >= 1 && observed <= truth, "el lector en vuelo devuelve un valor dentro del rango posible");
    assert.equal(await routersUndoDepth(), truth, "tras la carrera la caché se auto-cura a la pila real");
    assert.equal(undoDepthScanStats().cached, truth, "la caché fijada coincide con la pila real tras la mutación");
});

test("un escaneo sin mutación en vuelo fija la caché en una sola pasada (#215)", async () => {
    await resetDisk();
    await addLevel(1);
    await addLevel(2);
    resetUndoDepthStats();

    const observed = await routersUndoDepth();
    const second = await routersUndoDepth(); // servido desde caché

    assert.equal(observed, 2);
    assert.equal(second, 2);
    assert.equal(undoDepthScanStats().scans, 1, "sin mutación en vuelo basta un escaneo y la caché acierta");
    assert.equal(undoDepthScanStats().cached, 2);
});

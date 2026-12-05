// Regresión issue #233: el bucle de re-scan del undo-depth cache (guard de epoch
// de #215) estaba acotado solo "en la práctica": bajo invalidación continua los
// re-escaneos podían crecer sin limite.
//
// Fix: tope UNDO_SCAN_MAX_ITERATIONS (=50 en producción) + backoff incremental
// (5ms * iteración) entre re-scan y re-scan. Al superar el tope se emite UN warn
// por evento de overflow y se retorna la profundidad leída en la última iteración
// completa SIN cachearla (fail-open con señal visible: valor definido aunque
// posiblemente rancio, nunca un bucle infinito ni un fallo duro).
//
// Aislamiento igual que routers-undo-depth-race.test.mjs: COPILOT_HOME se fija
// ANTES del import; cada archivo de test corre en su propio proceso con
// `node --test`. Para que el overflow de 50 vueltas + backoff no tarde segundos,
// el seam test-only setUndoScanLoopLimitsForTests reduce el tope a 3 con backoff
// 0 en el test de overflow; el test de convergencia usa los límites de producción
// por defecto.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-undocap-"));
process.env.COPILOT_HOME = home;

const undoStack = await import("../persistence/undo-stack.mjs");
const { ROUTERS_DIR, ROUTERS_BAK_DIR } = await import("../persistence/paths.mjs");

const {
    UNDO_SCAN_MAX_ITERATIONS,
    routersUndoDepth,
    invalidateUndoDepthCache,
    undoDepthScanStats,
    resetUndoDepthStats,
    setUndoScanLoopLimitsForTests,
    undoScanOverflowLogged,
    runUntilSettledInvalidating,
} = undoStack;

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
    setUndoScanLoopLimitsForTests({}); // restaura los límites de producción
    await removeTempDir(home);
});

async function resetDisk() {
    await rm(ROUTERS_DIR, { recursive: true, force: true });
    await rm(ROUTERS_BAK_DIR, { recursive: true, force: true });
    await mkdir(ROUTERS_DIR, { recursive: true });
}

// Nivel de snapshot escrito directamente en disco (misma técnica que el test de #215).
async function addLevel(id) {
    const dir = join(ROUTERS_BAK_DIR, `undo-${id}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "seed.json"), routerDoc("seed"), "utf8");
    await writeFile(join(dir, ".meta"), JSON.stringify({ kind: "save", timestamp: "2026-12-01T00:00:00.000Z" }), "utf8");
}

test("el tope del bucle está exportado en 50 para producción (#233)", () => {
    assert.equal(UNDO_SCAN_MAX_ITERATIONS, 50);
});

test("invalidación en cada vuelta fuerza el tope: warn único + profundidad definida, sin colgar (#233)", async () => {
    await resetDisk();
    await addLevel(1);
    await addLevel(2);
    await addLevel(3); // pila real: 3 niveles
    resetUndoDepthStats();
    // Tope reducido a 3 y backoff 0: el overflow se alcanza sin segundos de sleeps.
    setUndoScanLoopLimitsForTests({ maxIterations: 3, backoffBaseMs: 0 });
    assert.equal(undoScanOverflowLogged(), false, "el seam re-arma el warn de overflow");

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    let depth;
    try {
        // Cada invalidate del pump cae dentro de la ventana de algún escaneo en
        // vuelo (readLevels encadena varios round-trips de fs y el pump invalida
        // una vez por turno del event loop), así que ningún escaneo converge y el
        // bucle termina POR EL TOPE, no por estabilidad del epoch.
        depth = await runUntilSettledInvalidating(routersUndoDepth, invalidateUndoDepthCache);
    } finally {
        console.warn = originalWarn;
    }

    // Fail-open con señal visible: el bucle terminó, devolvió la profundidad de la
    // última iteración completa y warnó exactamente una vez.
    assert.equal(depth, 3, "se retorna la profundidad leída en la última iteración completa");
    assert.equal(warnings.length, 1, "el overflow emite un único warn");
    assert.match(warnings[0], /re-scan loop hit its 3-iteration cap/);
    assert.equal(undoScanOverflowLogged(), true, "la señal de overflow queda visible para diagnóstico");

    const { scans, cached } = undoDepthScanStats();
    assert.equal(scans, 3, "el bucle hizo exactamente maxIterations escaneos y se detuvo");
    assert.equal(cached, null, "el valor de overflow NO se cachea: la próxima llamada vuelve a intentarlo");

    // Sin la invalidación continua, la siguiente llamada converge normal.
    setUndoScanLoopLimitsForTests({});
    const stable = await routersUndoDepth();
    assert.equal(stable, 3, "tras el overflow, una lectura sin carrera reconverge y cachea");
    assert.equal(undoDepthScanStats().cached, 3);
});

test("los límites de producción siguen vigentes: una sola invalidación reconverge sin warn (#233)", async () => {
    await resetDisk();
    await addLevel(1);
    resetUndoDepthStats();
    setUndoScanLoopLimitsForTests({}); // 50 + backoff 5ms*i, como en producción

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    let depth;
    try {
        const inFlight = routersUndoDepth();
        // Invalidación síncrona mientras el escaneo 1 está en vuelo: el guard la
        // detecta y programa el re-scan con backoff; el escaneo 2, ya sin carrera,
        // converge y cachea. El bucle acotado no cambia el resultado de #215.
        invalidateUndoDepthCache();
        depth = await inFlight;
    } finally {
        console.warn = originalWarn;
    }

    assert.equal(depth, 1, "el re-escaneo tras la invalidación devuelve la profundidad real");
    assert.equal(undoDepthScanStats().scans, 2, "la invalidación en vuelo forzó exactamente un re-escaneo");
    assert.equal(undoDepthScanStats().cached, 1, "sin más carreras, el valor se cachea con los límites por defecto");
    assert.equal(warnings.length, 0, "no se emite warn cuando el bucle converge antes del tope");
    assert.equal(undoScanOverflowLogged(), false);
});

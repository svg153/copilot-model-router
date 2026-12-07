// Tests unitarios DIRECTOS de persistence/undo-commands.mjs (issue #601).
//
// routers-undo-stack.test.mjs cubre la pila a través de la fachada (saveRouter /
// undoRouters / HTTP). Este archivo importa el módulo de comandos write-side por
// su nombre y ejercita cada primitiva aislada — snapshotRouters,
// writeRootMarkerMirror, dropLevel, restoreLevel (nivel moderno y nivel legacy
// pre-#166) — más las constantes de layout, sin servidor ni HTTP de por medio.
//
// Aislamiento igual que el resto de la suite: COPILOT_HOME se fija a un
// mkdtemp ANTES del import dinámico, porque paths.mjs resuelve ROUTERS_DIR /
// ROUTERS_BAK_DIR en tiempo de import. Determinista: sin sleeps, sin reloj real
// salvo el timestamp ISO del .meta (que se asserta por forma, no por valor).

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-undo-cmds-"));
// Issue #622: register teardown immediately after creating the temp dir so it
// always runs, even if a dynamic import or an assert in the middle throws.
// Without this the mkdtemp home leaked into %TEMP% on every run, unlike the
// rest of the suite (see persistence-units.test.mjs / routers-undo-stack).
after(async () => {
    delete process.env.COPILOT_HOME;
    await removeTempDir(home);
});
process.env.COPILOT_HOME = home;

const undoCommands = await import("../persistence/undo-commands.mjs");
const {
    LEVEL_PREFIX,
    LEVEL_META_FILE,
    LEGACY_LEVEL_ID,
    snapshotRouters,
    writeRootMarkerMirror,
    dropLevel,
    restoreLevel,
} = undoCommands;
const { readLevels, routersUndoDepth, resetUndoDepthStats } = await import("../persistence/undo-stack.mjs");
const { ROUTERS_DIR, ROUTERS_BAK_DIR, RENAME_MARKER } = await import("../persistence/paths.mjs");
const { ClientError } = await import("../routing/errors.mjs");

const rootMarkerPath = join(ROUTERS_BAK_DIR, RENAME_MARKER);
const levelDir = (id) => join(ROUTERS_BAK_DIR, `${LEVEL_PREFIX}${id}`);

// El contenido de los routers no se parsea en esta capa (readRouterFiles lee
// bytes planos), así que basta un JSON estable y distinto por router.
const routerFile = (name) => `${JSON.stringify({ version: 1, name }, null, 2)}\n`;

async function reset() {
    await rm(ROUTERS_DIR, { recursive: true, force: true });
    await rm(ROUTERS_BAK_DIR, { recursive: true, force: true });
    // El borrado cruza el módulo: la caché de profundidad debe quedar limpia.
    resetUndoDepthStats();
}

async function writeRouters(files) {
    await rm(ROUTERS_DIR, { recursive: true, force: true });
    await mkdir(ROUTERS_DIR, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        await writeFile(join(ROUTERS_DIR, name), content, "utf8");
    }
}

async function exists(path) {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
}

async function levelIds() {
    return (await readLevels()).map((level) => level.id);
}

// ------------------------------ layout constants -----------------------------

test("las constantes de layout del stack son el contrato documentado", () => {
    assert.equal(LEVEL_PREFIX, "undo-");
    assert.equal(LEVEL_META_FILE, ".meta");
    assert.equal(LEGACY_LEVEL_ID, 0);
});

// ------------------------------ snapshotRouters ------------------------------

test("pila vacía y routers vacíos: snapshotRouters no registra nada", async () => {
    await reset();
    await mkdir(ROUTERS_DIR, { recursive: true });
    const dir = await snapshotRouters();
    assert.equal(dir, null, "sin estado previo no hay nada que snapshotear");
    assert.equal(await exists(ROUTERS_BAK_DIR), false, "ni se crea el directorio de backup");
});

test("snapshotRouters empuja undo-1 con el estado previo y su .meta", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const dir = await snapshotRouters("save");
    assert.equal(dir, levelDir(1));
    assert.equal(await readFile(join(dir, "alfa.json"), "utf8"), routerFile("alfa"));
    const meta = JSON.parse(await readFile(join(dir, LEVEL_META_FILE), "utf8"));
    assert.equal(meta.kind, "save");
    assert.match(meta.timestamp, /^\d{4}-\d{2}-\d{2}T/, "timestamp ISO determinista en forma");
    assert.match(meta.revision, /^[0-9a-f]{16}$/, "fingerprint de 16 hex");
    assert.deepEqual(await levelIds(), [1]);
});

test("orden LIFO: los niveles se numeran de forma creciente y el más nuevo es el último", async () => {
    await reset();
    await writeRouters({ "a.json": routerFile("a") });
    assert.equal(await snapshotRouters("save"), levelDir(1));
    await writeRouters({ "a.json": routerFile("a"), "b.json": routerFile("b") });
    assert.equal(await snapshotRouters("delete"), levelDir(2));
    await writeRouters({ "b.json": routerFile("b") });
    assert.equal(await snapshotRouters("rename"), levelDir(3));
    // readLevels devuelve la pila de más vieja a más nueva; el próximo undo
    // restaura el último empujado.
    assert.deepEqual(await levelIds(), [1, 2, 3]);
    const levels = await readLevels();
    assert.deepEqual(
        levels.map((level) => level.kind),
        ["save", "delete", "rename"],
        "cada nivel recuerda la mutación que snapshoteó"
    );
});

test("un snapshot idéntico al nivel más nuevo se omite y devuelve ese nivel", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const first = await snapshotRouters("save");
    const second = await snapshotRouters("save");
    assert.equal(second, first, "el push duplicado no crea nivel: devuelve el top existente");
    assert.deepEqual(await levelIds(), [1], "la profundidad no crece con un no-op");
});

test("el estado vacío se registra una vez la pila tiene niveles (borrado deshacible)", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    await snapshotRouters("save");
    // Se borra el último router: el estado previo a la mutación es vacío y aún
    // así debe empujarse, porque eso es lo que hace deshacer el borrado.
    await rm(join(ROUTERS_DIR, "alfa.json"));
    const empty = await snapshotRouters("delete");
    assert.equal(empty, levelDir(2));
    assert.deepEqual(await levelIds(), [1, 2]);
    const emptyFiles = await readdir(empty);
    assert.equal(emptyFiles.filter((f) => f.endsWith(".json")).length, 0, "el nivel vacío no lleva *.json");
    assert.equal(await exists(join(empty, LEVEL_META_FILE)), true, "pero sí su .meta");
    // Restaurar el nivel con alfa lo recupera.
    const [legacyLevel] = (await readLevels()).filter((level) => level.id === 1);
    assert.equal(await restoreLevel(legacyLevel), true);
    assert.equal(await readFile(join(ROUTERS_DIR, "alfa.json"), "utf8"), routerFile("alfa"));
});

test("la pila está acotada: con 12 pushes solo sobreviven 10 niveles, cayendo los más viejos", async () => {
    await reset();
    for (let i = 1; i <= 12; i += 1) {
        await writeRouters({ [`r${i}.json`]: routerFile(`r${i}`) });
        await snapshotRouters("save");
    }
    const ids = await levelIds();
    assert.equal(ids.length, 10, "nunca pasa del límite");
    assert.deepEqual(ids, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12], "los dos más viejos cayeron primero");
});

test("snapshotRouters limpia el mirror de marker de la raíz antes de snapshotear", async () => {
    await reset();
    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    await writeFile(rootMarkerPath, JSON.stringify({ from: "alfa", to: "beta" }), "utf8");
    await writeRouters({ "beta.json": routerFile("beta") });
    await snapshotRouters("rename");
    assert.equal(await exists(rootMarkerPath), false, "un marker rancio no debe sobrevivir al snapshot");
    assert.equal(await exists(join(levelDir(1), RENAME_MARKER)), false, "el nivel nuevo tampoco hereda el marker");
});

// --------------------------- writeRootMarkerMirror ---------------------------

test("writeRootMarkerMirror con pila vacía borra el mirror y no crea nada", async () => {
    await reset();
    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    await writeFile(rootMarkerPath, JSON.stringify({ from: "x", to: "y" }), "utf8");
    await writeRootMarkerMirror([]);
    assert.equal(await exists(rootMarkerPath), false, "sin niveles no hay marker que espejar");
});

test("writeRootMarkerMirror copia el marker del nivel más nuevo a la raíz", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    await snapshotRouters("save");
    await mkdir(levelDir(1), { recursive: true });
    await writeFile(join(levelDir(1), RENAME_MARKER), JSON.stringify({ from: "alfa", to: "beta" }), "utf8");
    const levels = await readLevels();
    await writeRootMarkerMirror(levels);
    assert.deepEqual(JSON.parse(await readFile(rootMarkerPath, "utf8")), { from: "alfa", to: "beta" });
});

test("writeRootMarkerMirror borra el mirror cuando el nivel más nuevo no tiene marker", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    await snapshotRouters("save");
    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    await writeFile(rootMarkerPath, JSON.stringify({ from: "rancio", to: "viejo" }), "utf8");
    const levels = await readLevels();
    await writeRootMarkerMirror(levels);
    assert.equal(await exists(rootMarkerPath), false, "el marker de un nivel sin rename no se espeja");
});

// -------------------------------- dropLevel ---------------------------------

test("dropLevel borra el directorio del nivel e invalida la caché de profundidad", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    await snapshotRouters("save");
    assert.equal(await routersUndoDepth(), 1);
    const [level] = await readLevels();
    await dropLevel(level);
    assert.equal(await exists(levelDir(1)), false);
    assert.equal(await routersUndoDepth(), 0, "la caché no sobrevive al drop sin invalidación");
});

test("dropLevel de un nivel legacy limpia el backup plano sin tocar los niveles", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    await snapshotRouters("save"); // crea undo-1
    // Backup plano pre-#166 conviviendo con el nivel moderno.
    await writeFile(join(ROUTERS_BAK_DIR, "plano.json"), routerFile("plano"), "utf8");
    await writeFile(rootMarkerPath, JSON.stringify({ from: "plano", to: "alfa" }), "utf8");
    const legacy = { id: LEGACY_LEVEL_ID, dir: ROUTERS_BAK_DIR, legacy: true };
    await dropLevel(legacy);
    assert.equal(await exists(join(ROUTERS_BAK_DIR, "plano.json")), false, "el *.json plano cae");
    assert.equal(await exists(rootMarkerPath), false, "y su marker de raíz");
    assert.equal(await exists(levelDir(1)), true, "el nivel moderno intacto");
    assert.deepEqual(await levelIds(), [1]);
});

// ------------------------------ restoreLevel --------------------------------

test("restoreLevel restaura cambios y retira los ficheros creados tras el snapshot", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const dir = await snapshotRouters("save");
    // Mutación: alfa editado + gamma creado.
    await writeRouters({ "alfa.json": routerFile("alfa-editado"), "gamma.json": routerFile("gamma") });
    const changed = await restoreLevel({ id: 1, dir, legacy: false });
    assert.equal(changed, true);
    assert.equal(await readFile(join(ROUTERS_DIR, "alfa.json"), "utf8"), routerFile("alfa"));
    assert.equal(await exists(join(ROUTERS_DIR, "gamma.json")), false, "lo creado por la mutación desaparece");
});

test("restoreLevel sobre un directorio ya igual devuelve false sin tocar nada", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const dir = await snapshotRouters("save");
    const before = await readdir(ROUTERS_DIR);
    const changed = await restoreLevel({ id: 1, dir, legacy: false });
    assert.equal(changed, false);
    assert.deepEqual(await readdir(ROUTERS_DIR), before);
});

test("restoreLevel borra el fichero que creó un rename cuando el marker es seguro", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const dir = await snapshotRouters("save");
    await writeFile(join(dir, RENAME_MARKER), JSON.stringify({ from: "alfa", to: "beta" }), "utf8");
    // Estado tras el rename: alfa gone, beta presente.
    await rm(join(ROUTERS_DIR, "alfa.json"));
    await writeFile(join(ROUTERS_DIR, "beta.json"), routerFile("beta"), "utf8");
    const changed = await restoreLevel({ id: 1, dir, legacy: false });
    assert.equal(changed, true);
    assert.equal(await exists(join(ROUTERS_DIR, "beta.json")), false, "el fichero del rename se retira");
    assert.equal(await readFile(join(ROUTERS_DIR, "alfa.json"), "utf8"), routerFile("alfa"));
});

test("restoreLevel ignora markers malformados o con nombre inseguro (sin escaparse de routers/)", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const dir = await snapshotRouters("save");
    // Marker con path traversal: isSafeRouterName lo rechaza y nada se unlinka
    // fuera de ROUTERS_DIR.
    await writeFile(join(dir, RENAME_MARKER), JSON.stringify({ from: "alfa", to: "../evil" }), "utf8");
    const evilPath = join(ROUTERS_DIR, "..", "evil.json");
    await writeFile(evilPath, "no debe borrarse", "utf8");
    // Marker malformado (JSON inválido) y marker con "to" no string: tolerados.
    const changed = await restoreLevel({ id: 1, dir, legacy: false });
    assert.equal(changed, false, "sin diffs reales el restore es un no-op");
    assert.equal(await exists(evilPath), true, "el fichero fuera de routers/ sobrevive");
    // Segundo nivel con marker malformado: restoreLevel no lanza.
    const dir2 = levelDir(2);
    await mkdir(dir2, { recursive: true });
    await writeFile(join(dir2, "alfa.json"), routerFile("alfa"), "utf8");
    await writeFile(join(dir2, RENAME_MARKER), "{json roto", "utf8");
    await writeFile(join(dir2, "marker2"), "", "utf8"); // ruido irrelevante
    assert.equal(await restoreLevel({ id: 2, dir: dir2, legacy: false }), false);
    // Y un marker con "to" numérico tampoco explota.
    const dir3 = levelDir(3);
    await mkdir(dir3, { recursive: true });
    await writeFile(join(dir3, "alfa.json"), routerFile("alfa"), "utf8");
    await writeFile(join(dir3, RENAME_MARKER), JSON.stringify({ to: 42 }), "utf8");
    assert.equal(await restoreLevel({ id: 3, dir: dir3, legacy: false }), false);
});

// --------------------- integridad del snapshot (issue #638) ------------------

test("restoreLevel rechaza un snapshot truncado por fingerprint sin borrar routers (#638)", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const dir = await snapshotRouters("save"); // undo-1 = {alfa}, .meta.revision = fingerprint({alfa})
    // Crash a mitad del snapshot: se pierde un fichero del nivel pero el .meta
    // sobrevive con su fingerprint, dejando el nivel incompleto.
    await rm(join(dir, "alfa.json"));
    // Mutación posterior que el usuario podría perder si el restore borrara en bloque.
    await writeRouters({ "gamma.json": routerFile("gamma") });
    // El fingerprint del .meta ya no cuadra con el contenido presente → ClientError.
    await assert.rejects(() => restoreLevel({ id: 1, dir, legacy: false }), (err) => {
        assert.ok(err instanceof ClientError, "un snapshot incompleto es un error de cliente");
        assert.equal(err.message.includes(dir), false, "el mensaje no filtra el path del nivel");
        return true;
    });
    // Ningún router fue tocado: gamma sobrevive y alfa no se restauró ni se borró.
    assert.equal(await exists(join(ROUTERS_DIR, "gamma.json")), true, "gamma sobrevive: el restore abortó sin tocar disco");
    assert.equal(await exists(join(ROUTERS_DIR, "alfa.json")), false, "alfa no fue restaurado ni borrado");
});

test("restoreLevel rechaza un fichero del snapshot con JSON truncado (#638)", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa") });
    const dir = await snapshotRouters("save");
    // Proceso muerto escribiendo un fichero del nivel: bytes truncados a mitad.
    await writeFile(join(dir, "alfa.json"), '{"version": 1, "na', "utf8");
    await writeRouters({ "gamma.json": routerFile("gamma") });
    await assert.rejects(() => restoreLevel({ id: 1, dir, legacy: false }), (err) => {
        assert.ok(err instanceof ClientError, "un fichero con JSON roto es un error de cliente");
        assert.equal(err.message.includes(dir), false, "el mensaje no filtra el path del nivel");
        return true;
    });
    assert.equal(await exists(join(ROUTERS_DIR, "gamma.json")), true, "gamma sobrevive: nada se borró");
});

test("restoreLevel de un nivel sin .meta restaura ficheros pero no borra (#638)", async () => {
    await reset();
    await mkdir(ROUTERS_DIR, { recursive: true });
    // Nivel moderno escrito a mano SIN .meta (push anterior al fix, o crash antes
    // del commit): la completitud del snapshot no es verificable.
    const dir = levelDir(1);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "alfa.json"), routerFile("alfa"), "utf8");
    // Mutación posterior: alfa editado + gamma creado.
    await writeRouters({ "alfa.json": routerFile("alfa-editado"), "gamma.json": routerFile("gamma") });
    const changed = await restoreLevel({ id: 1, dir, legacy: false });
    assert.equal(changed, true, "alfa se restaura desde el snapshot");
    assert.equal(await readFile(join(ROUTERS_DIR, "alfa.json"), "utf8"), routerFile("alfa"));
    // Sin .meta no hay verificación → NO se autoriza borrar lo que el snapshot no
    // conocía (gamma pudo no estar snapshoteado).
    assert.equal(await exists(join(ROUTERS_DIR, "gamma.json")), true, "gamma sobrevive: nivel sin .meta no autoriza unlink");
});

test("snapshotRouters no deja ficheros .tmp huérfanos en el nivel (#638)", async () => {
    await reset();
    await writeRouters({ "alfa.json": routerFile("alfa"), "beta.json": routerFile("beta") });
    const dir = await snapshotRouters("save");
    const entries = await readdir(dir);
    assert.equal(entries.filter((f) => f.endsWith(".tmp")).length, 0, "el write atómico no deja tmps huérfanos");
    assert.deepEqual(
        entries.filter((f) => f.endsWith(".json")).sort(),
        ["alfa.json", "beta.json"],
        "el contenido se escribe completo"
    );
    assert.equal(entries.includes(LEVEL_META_FILE), true, "el .meta queda como marcador de commit");
});

// ------------------------- restoreLevel (legacy pre-#166) ---------------------

test("restoreLevel legacy: intercambio por fichero, conserva lo que el backup no tenía", async () => {
    await reset();
    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    await writeFile(join(ROUTERS_BAK_DIR, "alfa.json"), routerFile("alfa-viejo"), "utf8");
    // Estado actual: alfa modificado + beta creado después del backup plano.
    await writeRouters({ "alfa.json": routerFile("alfa-nuevo"), "beta.json": routerFile("beta") });
    const changed = await restoreLevel({ id: LEGACY_LEVEL_ID, dir: ROUTERS_BAK_DIR, legacy: true });
    assert.equal(changed, true);
    assert.equal(await readFile(join(ROUTERS_DIR, "alfa.json"), "utf8"), routerFile("alfa-viejo"));
    assert.equal(
        await exists(join(ROUTERS_DIR, "beta.json")),
        true,
        "la semántica single-step no borra lo que el backup plano no conocía"
    );
});

test("restoreLevel legacy devuelve false cuando el directorio ya coincide con el backup", async () => {
    await reset();
    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    await writeFile(join(ROUTERS_BAK_DIR, "alfa.json"), routerFile("alfa"), "utf8");
    await writeRouters({ "alfa.json": routerFile("alfa") });
    assert.equal(await restoreLevel({ id: LEGACY_LEVEL_ID, dir: ROUTERS_BAK_DIR, legacy: true }), false);
});

test("restoreLevel legacy borra el fichero del rename marcado por el .last-rename plano", async () => {
    await reset();
    await mkdir(ROUTERS_BAK_DIR, { recursive: true });
    await writeFile(join(ROUTERS_BAK_DIR, "alfa.json"), routerFile("alfa"), "utf8");
    await writeFile(rootMarkerPath, JSON.stringify({ from: "alfa", to: "beta" }), "utf8");
    // Estado tras el rename: beta existe, alfa no.
    await writeRouters({ "beta.json": routerFile("beta") });
    const changed = await restoreLevel({ id: LEGACY_LEVEL_ID, dir: ROUTERS_BAK_DIR, legacy: true });
    assert.equal(changed, true);
    assert.equal(await exists(join(ROUTERS_DIR, "beta.json")), false, "el fichero del rename se retira");
    assert.equal(await readFile(join(ROUTERS_DIR, "alfa.json"), "utf8"), routerFile("alfa"));
});

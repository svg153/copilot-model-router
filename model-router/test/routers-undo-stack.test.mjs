// Tests de la pila de snapshots del deshacer (issue #166): el undo deja de ser
// de un solo paso. Cada mutación de routers/ empuja un nivel acotado (máx. 10)
// bajo routers.bak/undo-<id>/ y /routers/undo repite el último snapshot hasta
// agotar la pila, que responde con un ClientError 400 (semántica de #141).
// Se cubre además el ajuste del grill: el sidecar .last-rename viaja con cada
// nivel, de modo que deshacer un renombrado dentro de una pila multi-paso
// restaura el nombre original y retira el fichero nuevo.
//
// Aislamiento igual que router-rename.test.mjs: COPILOT_HOME se fija antes del
// import para que routing.mjs resuelva ROUTERS_DIR a un directorio desechable.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-undos-"));
process.env.COPILOT_HOME = home;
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

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
// Seam de test (#196): `reset` vacía routers.bak por fuera del módulo, así que
// debe invalidar la caché de profundidad igual que haría un reconcile de arranque.
const { resetUndoDepthStats } = await import("../routing-persistence.mjs");

const routersDir = routing.ROUTERS_DIR;
const routersBakDir = routing.ROUTERS_BAK_DIR;
const markerPath = join(routersBakDir, ".last-rename");

// El límite y el prefijo de niveles son internos a routing-persistence.mjs.
const STACK_LIMIT = 10;
const levelDir = (id) => join(routersBakDir, `undo-${id}`);

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({
            providers: [
                {
                    name: "custom",
                    models: [
                        { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                        { id: "custom/think", label: "Think", vendor: "custom", tier: "mid" },
                    ],
                },
            ],
            source: "fallback",
            fetchedAt: "2026-11-12T00:00:00.000Z",
        }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

function routerDoc(name, displayName = name) {
    return {
        version: 1,
        name,
        displayName,
        switching: "manual",
        routes: [{ name: "r", models: ["custom/flash"] }],
    };
}

const postJson = async (path, body) => {
    const res = await fetch(`${entry.url}${path.replace(/^\//, "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
};

const getJson = async (path) => {
    const res = await fetch(`${entry.url}${path.replace(/^\//, "")}`);
    return { status: res.status, body: await res.json().catch(() => null) };
};

// Cada test parte de cero: la pila es estado compartido del proceso.
async function reset() {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    // El borrado cruza el módulo: invalida la caché de profundidad (#196).
    resetUndoDepthStats();
}

async function names() {
    return (await routing.loadRouters()).map((r) => r.name).sort();
}

async function levelDirs() {
    try {
        const entries = await readdir(routersBakDir, { withFileTypes: true });
        return entries
            .filter((e) => e.isDirectory() && /^undo-\d+$/.test(e.name))
            .map((e) => Number(e.name.slice("undo-".length)))
            .sort((a, b) => a - b);
    } catch {
        return [];
    }
}

async function exists(path) {
    try {
        await readFile(path);
        return true;
    } catch {
        return false;
    }
}

test("tres cambios y tres undos vuelven al estado inicial", async () => {
    await reset();
    // El primer guardado no empuja nivel: no hay nada quesnapshotear (carpeta vacía).
    const first = await routing.saveRouter(routerDoc("alfa"));
    assert.equal(first.undos, 0, "carpeta vacía: no hay nada que snapshotear");

    assert.equal((await routing.saveRouter(routerDoc("beta"))).undos, 1);
    assert.equal((await routing.saveRouter(routerDoc("beta", "Beta editado"))).undos, 2);
    assert.equal((await routing.deleteRouter("alfa")).undos, 3);
    assert.deepEqual(await names(), ["beta"]);
    assert.equal(await routing.routersUndoDepth(), 3);

    const v2 = await routing.undoRouters();
    assert.deepEqual(await names(), ["alfa", "beta"]);
    assert.equal(v2.undos, 2, "la respuesta dice cuántos deshaceres quedan");
    // Se recuperó el beta editado (el snapshot previo a borrar alfa).
    assert.equal((await routing.loadRouters()).find((r) => r.name === "beta").displayName, "Beta editado");

    await routing.undoRouters();
    assert.equal((await routing.loadRouters()).find((r) => r.name === "beta").displayName, "beta");

    const back = await routing.undoRouters();
    assert.deepEqual(back.routers.map((r) => r.name).sort(), ["alfa"]);
    assert.equal(back.undos, 0);
    assert.deepEqual(await names(), ["alfa"]);
    assert.equal(await routing.routersUndoDepth(), 0);
});

test("pila agotada: el undo responde 400 con el motivo", async () => {
    await reset();
    const empty = await postJson("/routers/undo", {});
    assert.equal(empty.status, 400, "sin snapshots el undo es un error de cliente");
    assert.match(empty.body.error, /No hay una versión anterior/);

    await postJson("/routers/save", routerDoc("alfa"));
    await postJson("/routers/save", routerDoc("beta"));
    const first = await postJson("/routers/undo", {});
    assert.equal(first.status, 200);
    assert.equal(first.body.undos, 0);
    assert.deepEqual(first.body.routers.map((r) => r.name).sort(), ["alfa"]);

    const second = await postJson("/routers/undo", {});
    assert.equal(second.status, 400, "la pila ya se agotó");
    assert.match(second.body.error, /No hay una versión anterior/);
    assert.equal((await getJson("/routers")).body.undos, 0, "GET /routers informa la profundidad");
});

test("la pila está acotada a 10 niveles y se recorta por el más viejo", async () => {
    await reset();
    await routing.saveRouter(routerDoc("r1"));
    for (let i = 2; i <= 13; i += 1) {
        await routing.saveRouter(routerDoc(`r${i}`));
    }
    assert.equal(await routing.routersUndoDepth(), STACK_LIMIT, "nunca pasa del límite");
    const ids = await levelDirs();
    assert.equal(ids.length, STACK_LIMIT);
    assert.equal(new Set(ids).size, STACK_LIMIT, "un directorio por nivel");
    assert.ok(ids.every((id) => Number.isInteger(id) && id > 0));
    // Los niveles se numeran de forma creciente y el stack los devuelve del más nuevo.
    const stack = await routing.routersUndoStack();
    assert.deepEqual(stack.map((l) => l.id), [...ids].reverse());

    // Diez undos seguidos agotan la pila; el onceavo es 400.
    for (let i = 0; i < STACK_LIMIT; i += 1) {
        const res = await routing.undoRouters();
        assert.equal(res.undos, STACK_LIMIT - i - 1);
    }
    assert.deepEqual(await levelDirs(), []);
    await assert.rejects(() => routing.undoRouters(), /No hay una versión anterior/);
});

test("un renombrado dentro de la pila restaura el nombre original y borra el nuevo", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    await routing.saveRouter(routerDoc("gamma"));
    const renamed = await routing.saveRouter(routerDoc("beta"), { originalName: "alfa" });
    assert.deepEqual(await names(), ["beta", "gamma"]);
    assert.equal(renamed.undos, 2);
    assert.equal(await exists(markerPath), true, "el marker vive en la raíz de routers.bak");
    assert.equal(await exists(join(levelDir(2), ".last-rename")), true, "y también en su nivel");

    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name).sort(), ["alfa", "gamma"]);
    assert.equal(await exists(join(routersDir, "beta.json")), false, "el fichero del rename se retira");
    assert.equal(undone.undos, 1, "queda un deshacer más en la pila");
    // El nivel siguiente no era un renombrado: el marker de la raíz se consume.
    assert.equal(await exists(markerPath), false);

    await routing.undoRouters();
    assert.deepEqual(await names(), ["alfa"]);
    await assert.rejects(() => routing.undoRouters(), /No hay una versión anterior/);
});

test("el marker de nivel manda: un rename viejo no borra un router posterior", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    await routing.saveRouter(routerDoc("beta"), { originalName: "alfa" });
    // Tras el rename se crea gamma: su snapshot no lleva marker.
    await routing.saveRouter(routerDoc("gamma"));
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name).sort(), ["beta"]);
    assert.equal(await exists(join(routersDir, "gamma.json")), false, "se deshace la creación de gamma");
    assert.equal(await exists(join(routersDir, "alfa.json")), false, "alfa sigue renombrado: no hay marker en este nivel");
});

test("un backup plano de la versión anterior se lee como nivel más viejo", async () => {
    await reset();
    await mkdir(routersDir, { recursive: true });
    await writeFile(join(routersDir, "beta.json"), `${JSON.stringify(routerDoc("beta"), null, 2)}\n`, "utf8");
    // Formato pre-#166: *.json planos en routers.bak y su .last-rename en la raíz.
    await mkdir(routersBakDir, { recursive: true });
    await writeFile(join(routersBakDir, "alfa.json"), `${JSON.stringify(routerDoc("alfa"), null, 2)}\n`, "utf8");
    await writeFile(join(routersBakDir, ".last-rename"), JSON.stringify({ from: "alfa", to: "beta" }), "utf8");

    const stack = await routing.routersUndoStack();
    assert.equal(stack.length, 1);
    assert.equal(stack[0].legacy, true, "el backup plano cuenta como nivel");
    assert.equal(stack[0].id, 0);
    assert.match(stack[0].timestamp, /^\d{4}-\d{2}-\d{2}T/, "su timestamp sale del mtime del directorio");
    assert.equal(stack[0].timestamp, (await stat(routersBakDir)).mtime.toISOString());

    // Primer undo: exactamente la semántica single-step de antes (intercambio + marker).
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name).sort(), ["alfa"]);
    assert.equal(await exists(join(routersDir, "beta.json")), false);
    assert.equal(await exists(markerPath), false, "el marker plano se consume");
    assert.equal(undone.undos, 0);
    await assert.rejects(() => routing.undoRouters(), /No hay una versión anterior/);
});

test("backup plano y niveles nuevos conviven: el undo empieza por el más nuevo", async () => {
    await reset();
    await mkdir(routersDir, { recursive: true });
    await mkdir(routersBakDir, { recursive: true });
    await writeFile(join(routersBakDir, "alfa.json"), `${JSON.stringify(routerDoc("alfa"), null, 2)}\n`, "utf8");
    await writeFile(join(routersBakDir, "delta.json"), `${JSON.stringify(routerDoc("delta"), null, 2)}\n`, "utf8");
    // routers/ existe pero no procede del backup plano: el save empuja un nivel nuevo.
    await writeFile(join(routersDir, "epsilon.json"), `${JSON.stringify(routerDoc("epsilon"), null, 2)}\n`, "utf8");

    await routing.saveRouter(routerDoc("zeta"));
    assert.equal(await routing.routersUndoDepth(), 2, "el plano es el nivel 0 y el save añade uno");
    assert.deepEqual((await routing.routersUndoStack()).map((l) => l.id), [1, 0]);

    const first = await routing.undoRouters();
    assert.deepEqual(first.routers.map((r) => r.name).sort(), ["epsilon"]);
    assert.equal(first.undos, 1);

    const second = await routing.undoRouters();
    assert.deepEqual(second.routers.map((r) => r.name).sort(), ["alfa", "delta", "epsilon"]);
    assert.equal(second.undos, 0, "la pila se agota con el nivel plano");
    // El nivel legacy conserva el intercambio por fichero de antes de #166: no borra
    // lo que no existía en el backup.
    assert.equal(await exists(join(routersDir, "epsilon.json")), true);
});

test("un snapshot muerto no atasca la pila: el undo sigue retrocediendo", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    await routing.saveRouter(routerDoc("beta"));
    // Guardar beta otra vez igual: el nivel nuevo replica la carpeta actual.
    const noop = await routing.saveRouter(routerDoc("beta"));
    assert.equal(noop.undos, 2, "el nivel duplicado existe, pero está muerto");
    const res = await routing.undoRouters();
    assert.deepEqual(res.routers.map((r) => r.name).sort(), ["alfa"]);
    assert.equal(res.undos, 0, "el undo se salta el snapshot muerto y usa el válido");
});

test("routersUndoStack expone la metadata de cada nivel", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    await routing.saveRouter(routerDoc("beta"));
    await routing.saveRouter(routerDoc("gamma"), { originalName: "beta" });
    const beforeDelete = await routing.routersRevision();
    await routing.deleteRouter("alfa");

    const stack = await routing.routersUndoStack();
    assert.deepEqual(stack.map((l) => l.kind), ["delete", "rename", "save"]);
    assert.equal(stack.length, 3);
    for (const level of stack) {
        assert.match(level.timestamp, /^\d{4}-\d{2}-\d{2}T/, "timestamp ISO legible");
        assert.equal(typeof level.revision, "string");
        assert.notEqual(level.revision, "");
        assert.equal(level.legacy, false);
    }
    // La revisión del nivel más nuevo es la de los routers justo antes de borrar alfa.
    assert.equal(stack[0].revision, beforeDelete);
    assert.equal(await routing.routersUndoDepth(), stack.length);
});

test("GET /routers y las mutaciones exponen la profundidad de la pila", async () => {
    await reset();
    assert.equal((await getJson("/routers")).body.undos, 0);
    const saved = await postJson("/routers/save", routerDoc("alfa"));
    assert.equal(saved.status, 200);
    assert.equal(saved.body.undos, 0, "primer guardado: nada que snapshotear");
    const saved2 = await postJson("/routers/save", routerDoc("beta"));
    assert.equal(saved2.body.undos, 1);
    assert.equal((await getJson("/routers")).body.undos, 1);
    const deleted = await postJson("/routers/delete", { name: "beta" });
    assert.equal(deleted.body.undos, 2);
    const undone = await postJson("/routers/undo", {});
    assert.equal(undone.body.undos, 1);
});

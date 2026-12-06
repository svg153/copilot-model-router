// Tests del renombrado reversible de routers (issue #146): POST /routers/save
// con `originalName` borra el fichero anterior en vez de dejarlo huérfano, y el
// deshacer del renombrado restaura el nombre viejo y elimina el nuevo en el
// mismo paso. Aislamiento igual que routing-routers.test.mjs: COPILOT_HOME debe
// fijarse antes del import para que routing.mjs resuelva ROUTERS_DIR a un
// directorio desechable.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-rename-"));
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

const routersDir = routing.ROUTERS_DIR;
const routersBakDir = routing.ROUTERS_BAK_DIR;
const markerPath = join(routersBakDir, ".last-rename");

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

const ALFA = {
    version: 1,
    name: "alfa",
    displayName: "Alfa",
    switching: "manual",
    routes: [{ name: "r", models: ["custom/flash"] }],
};

const postJson = async (path, body) => {
    const res = await fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
};

// Cada test empieza con directorios de routers limpios: el undo intercambia estado
// entre tests y compartirlo haría los aserciones frágiles.
async function reset() {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
}

async function listOnDisk() {
    try {
        const entries = await readdir(routersDir);
        return entries.filter((f) => f.endsWith(".json")).sort();
    } catch {
        return [];
    }
}

async function marker() {
    return JSON.parse(await readFile(markerPath, "utf8"));
}

test("un renombrado borra el fichero anterior y deja el marker", async () => {
    await reset();
    await routing.saveRouter(ALFA);
    const res = await routing.saveRouter({ ...ALFA, name: "beta" }, { originalName: "alfa" });
    assert.equal(res.router.name, "beta");
    // El huérfano desaparece y loadRouters (que filtra .json) nunca ve el marker.
    assert.deepEqual(await listOnDisk(), ["beta.json"]);
    assert.deepEqual((await routing.loadRouters()).map((r) => r.name), ["beta"]);
    const m = await marker();
    assert.equal(m.from, "alfa");
    assert.equal(m.to, "beta");
});

test("el deshacer del renombrado restaura el nombre viejo y borra el nuevo", async () => {
    await reset();
    await routing.saveRouter(ALFA);
    await routing.saveRouter({ ...ALFA, name: "beta" }, { originalName: "alfa" });
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name), ["alfa"]);
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
    // El backup quedó vacío y el marker se consumió: un segundo deshacer no-op.
    await assert.rejects(() => routing.undoRouters(), /No hay una versión anterior/);
});

test("originalName igual al nombre o ausente es un guardado normal", async () => {
    await reset();
    await routing.saveRouter(ALFA);
    await routing.saveRouter({ ...ALFA, displayName: "Alfa 2" }, { originalName: "alfa" });
    await routing.saveRouter({ ...ALFA, displayName: "Alfa 3" });
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
    assert.deepEqual((await routing.loadRouters()).map((r) => r.name), ["alfa"]);
    // Ni un guardado con mismo nombre ni uno sin originalName escriben marker.
    await assert.rejects(() => readFile(markerPath, "utf8"));
});

test("un originalName inválido falla con ClientError y no toca el disco", async () => {
    await reset();
    await routing.saveRouter(ALFA);
    for (const bad of ["../evil", "ALFA", "a/b", ".oculto"]) {
        await assert.rejects(
            () => routing.saveRouter({ ...ALFA, name: "beta" }, { originalName: bad }),
            /Nombre de router inválido/
        );
    }
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
    assert.deepEqual((await routing.loadRouters()).map((r) => r.name), ["alfa"]);
});

test("un renombrado con baseRevision obsoleta falla 412 y no borra nada", async () => {
    await reset();
    await routing.saveRouter(ALFA);
    const res = await postJson("routers/save", {
        ...ALFA,
        name: "beta",
        originalName: "alfa",
        baseRevision: "reversion-que-no-existe",
    });
    assert.equal(res.status, 412);
    // El check de concurrencia es previo a cualquier unlink: el viejo sobrevive.
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
});

test("flujo HTTP completo: renombrar y deshacer vía /routers/*", async () => {
    await reset();
    const saved = await postJson("routers/save", ALFA);
    assert.equal(saved.status, 200);
    const renamed = await postJson("routers/save", {
        ...ALFA,
        name: "beta",
        originalName: "alfa",
        baseRevision: saved.body.revision,
    });
    assert.equal(renamed.status, 200);
    assert.deepEqual(await listOnDisk(), ["beta.json"]);
    const undone = await postJson("routers/undo", {});
    assert.equal(undone.status, 200);
    assert.deepEqual(undone.body.routers.map((r) => r.name), ["alfa"]);
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
});

test("un marker rancio lo limpia el siguiente snapshot y cada undo deshace un paso", async () => {
    await reset();
    await routing.saveRouter(ALFA);
    await routing.saveRouter({ ...ALFA, name: "beta" }, { originalName: "alfa" });
    // Guardado posterior: snapshotRouters consume el marker raíz del renombrado.
    await routing.saveRouter({ ...ALFA, name: "gamma" });
    await assert.rejects(() => readFile(markerPath, "utf8"));
    // Issue #166: el undo devuelve la foto completa del nivel, así que gamma (creado
    // tras ese snapshot) desaparece y beta vuelve a ser el único router.
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name), ["beta"]);
    assert.deepEqual(await listOnDisk(), ["beta.json"]);
    // El marker vive por nivel: el segundo undo deshace el renombrado alfa→beta.
    const again = await routing.undoRouters();
    assert.deepEqual(again.routers.map((r) => r.name), ["alfa"]);
    assert.deepEqual(await listOnDisk(), ["alfa.json"]);
    // Pila agotada: el tercer undo informa en lugar de devolver un éxito vacío.
    await assert.rejects(() => routing.undoRouters(), /No hay una versión anterior/);
});

test("renombrar desde un nombre inexistente no falla y el marker se limpia", async () => {
    await reset();
    const res = await routing.saveRouter({ ...ALFA, name: "beta" }, { originalName: "fantasma" });
    assert.equal(res.router.name, "beta");
    assert.deepEqual(await listOnDisk(), ["beta.json"]);
    assert.equal((await marker()).from, "fantasma");
    // El siguiente snapshot borra el marker aunque el undo no lo consumiera.
    await routing.saveRouter({ ...ALFA, name: "gamma" });
    await assert.rejects(() => readFile(markerPath, "utf8"));
    assert.deepEqual(await listOnDisk(), ["beta.json", "gamma.json"]);
});

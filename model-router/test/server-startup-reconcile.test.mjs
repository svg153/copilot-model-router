// Issue #178: el arranque del servidor reconcilia los routers.
//
// reconcileRouters() existía desde #167 y se documentaba como "lo que llama un
// hook de arranque", pero ningún hook existía: un proceso muerto a mitad de un
// rename dejaba el directorio incoherente (contenido nuevo bajo el nombre viejo
// + journal ".rename-*" huérfano) hasta que el usuario lanzaba otra mutación.
// Si nunca la lanzaba, el estado persistía indefinidamente.
//
// startServer() ahora agota la recuperación antes de poder servir una lectura de
// routers, y un fallo de la recuperación degrada a una línea del log local
// (#108/#144) en lugar de tumbar el canvas. Mismo aislamiento de COPILOT_HOME
// que routers-concurrency.test.mjs: directorio temporal, import tras fijar el
// entorno, servidor loopback real sobre puerto efímero.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-178-"));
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
const routerFile = (name) => join(routersDir, `${name}.json`);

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

function routerDoc(name) {
    return {
        version: 1,
        name,
        displayName: name,
        switching: "manual",
        routes: [{ name: "r", models: ["custom/flash"] }],
    };
}

const raw = (name) => `${JSON.stringify(routerDoc(name), null, 2)}\n`;
const ALFA_RAW = raw("alfa");
const BETA_STAGED_RAW = raw("beta"); // el contenido nuevo que el rename llevaba

const servers = [];
const logged = [];

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    for (const entry of servers) await closeServer(entry);
    await removeTempDir(home);
});

/** Arranca el servidor real con los deps mínimos de producción y lo registra. */
async function boot(overrides = {}) {
    const entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: (error) => {
            logged.push(error);
        },
        ...overrides,
    });
    servers.push(entry);
    return entry;
}

async function resetRouters(files = {}) {
    await rm(routersDir, { recursive: true, force: true });
    await mkdir(routersDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
        await writeFile(routerFile(name), content, "utf8");
    }
}

async function jsonFiles() {
    try {
        const entries = await readdir(routersDir);
        return entries.filter((f) => f.endsWith(".json")).sort();
    } catch {
        return [];
    }
}

async function journals() {
    try {
        const entries = await readdir(routersDir);
        return entries.filter((f) => f.startsWith(".rename-")).sort();
    } catch {
        return [];
    }
}

/** Simula la muerte del proceso tras escribir el contenido nuevo en la ruta vieja. */
async function plantInterruptedRename() {
    await resetRouters({ alfa: BETA_STAGED_RAW });
    await writeFile(
        join(routersDir, ".rename-crash"),
        JSON.stringify({
            from: "alfa",
            to: "beta",
            content: BETA_STAGED_RAW,
            previous: ALFA_RAW,
        }),
        "utf8"
    );
}

async function getRouters(entry) {
    const res = await fetch(new URL("/routers", entry.url));
    return { res, body: await res.json() };
}

// --------------------------------------------------------------------------
// 1) El hook existe y es parte del arranque.
// --------------------------------------------------------------------------

test("startServer ejecuta la reconciliación antes de escuchar (hook de arranque)", async () => {
    const src = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
    assert.match(src, /import\s*\{[\s\S]*?\breconcileRouters\b[\s\S]*?\}\s*from\s*"\.\/routing\.mjs";/,
        "server.mjs debe importar reconcileRouters de la fachada de persistencia");
    const reconcileAt = src.indexOf("await reconcile();");
    assert.notEqual(reconcileAt, -1, "startServer debe esperar la reconciliación");
    const listenAt = src.indexOf('server.listen(0, "127.0.0.1"');
    assert.ok(listenAt > reconcileAt, "la reconciliación ocurre antes de que el servidor pueda servir lecturas");
});

// --------------------------------------------------------------------------
// 2) Rename interrumpido: el arranque lo converge.
// --------------------------------------------------------------------------

test("arranque con journal huérfano: rename completado antes de la primera lectura", async () => {
    await plantInterruptedRename();
    // Estado incoherente antes de arrancar: contenido nuevo bajo el nombre viejo.
    assert.deepEqual(await jsonFiles(), ["alfa.json"]);
    assert.deepEqual(await journals(), [".rename-crash"]);

    const entry = await boot();

    // El hook corre dentro de startServer, así que el disco ya está convergido
    // cuando la función resuelve: no hace falta ninguna mutación del usuario.
    assert.deepEqual(await journals(), [], "el journal se consume en el arranque");
    assert.deepEqual(await jsonFiles(), ["beta.json"]);
    assert.equal(
        await readFile(routerFile("beta"), "utf8"),
        BETA_STAGED_RAW,
        "beta lleva el contenido nuevo del rename, no el viejo"
    );

    // La primera lectura de routers que ve el canvas ya es la reconciliada.
    const { res, body } = await getRouters(entry);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(body.routers.map((r) => r.name), ["beta"]);
    assert.equal(body.revision, await routing.routersRevision());
});

test("arranque con rename abandonable: el viejo conserva sus bytes", async () => {
    await resetRouters({ alfa: ALFA_RAW });
    await writeFile(
        join(routersDir, ".rename-crash"),
        JSON.stringify({ from: "alfa", to: "beta", content: BETA_STAGED_RAW, previous: ALFA_RAW }),
        "utf8"
    );

    await boot();

    assert.deepEqual(await journals(), []);
    assert.deepEqual(await jsonFiles(), ["alfa.json"]);
    assert.equal(await readFile(routerFile("alfa"), "utf8"), ALFA_RAW);
});

test("arranque sin journals: los routers y su revisión no se alteran", async () => {
    await resetRouters({ alfa: ALFA_RAW, beta: BETA_STAGED_RAW });
    const before = await routing.routersRevision();

    const entry = await boot();

    assert.deepEqual(await jsonFiles(), ["alfa.json", "beta.json"]);
    assert.deepEqual(await journals(), []);
    assert.equal(await routing.routersRevision(), before, "arranque idempotente: sin cambio de revisión");
    const { body } = await getRouters(entry);
    assert.deepEqual(body.routers.map((r) => r.name), ["alfa", "beta"]);
});

// --------------------------------------------------------------------------
// 3) Un fallo de la recuperación no puede tumbar el canvas.
// --------------------------------------------------------------------------

test("reconciliación que falla: el servidor arranca igual y el detalle va solo al log", async () => {
    await plantInterruptedRename();
    logged.length = 0;
    const boom = new Error("recovery failed");

    const entry = await boot({
        reconcileRouters: async () => {
            throw boom;
        },
    });

    assert.ok(entry.url, "el arranque no depende del éxito de la reconciliación");
    const { res, body } = await getRouters(entry);
    assert.equal(res.status, 200, "los endpoints siguen sirviendo");
    assert.deepEqual(logged, [boom], "el detalle va al canal local de la extensión");
    const text = JSON.stringify(body);
    assert.doesNotMatch(text, /recovery failed/, "el fallo interno nunca llega al canvas");
    assertNoPathLeak(text, "GET /routers con reconciliación fallida", [home]);
    // Sin hook que la agote, la recuperación queda pendiente para la siguiente mutación.
    assert.deepEqual(await journals(), [".rename-crash"]);
});

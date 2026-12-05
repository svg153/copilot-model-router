// Issue #180: recuperación post-crash del journal de renames + guard
// newer-truth en finaliseRenameJournal.
//
// El rename de routers es write-ahead: (1) journal ".rename-*" con el contenido
// nuevo, (2) staging del contenido nuevo sobre la ruta vieja (writeAtomic),
// (3) rename atómico como único paso de commit. Este suite inyecta un fallo
// determinista en CADA uno de los tres puntos con la costura de test
// `injectFsFailure` de routing-persistence.mjs (un solo disparo, código EIO:
// ningún catch() de la recuperación puede enmascararla) y comprueba que
// ningún punto de fallo deja estado incoherente visible. La muerte del proceso
// se simula plantando el journal en cada estado intermedio tmp→final, y se
// verifica que la reconciliación — explícita o la que dispara cualquier
// mutación (hook de #178) — la converge de forma determinista sin destruir
// jamás un estado más nuevo: el guard newer-truth solicitado por #180, que
// impide que el rename de replay pise un destino con contenido distinto del
// staged.
//
// Aislamiento igual que routers-concurrency.test.mjs: COPILOT_HOME se fija
// antes del import; sin servidor HTTP, routing.mjs es el contrato real.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-180-"));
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

const routing = await import("../routing.mjs");
// La costura de inyección es interna de persistencia y NO forma parte de la
// fachada pública de routing.mjs (contrato de 48 nombres fijado en
// routing-modules.test.mjs): se importa del módulo que la define.
const { injectFsFailure, clearInjectedFsFailure } = await import("../routing-persistence.mjs");

const routersDir = routing.ROUTERS_DIR;
const routersBakDir = routing.ROUTERS_BAK_DIR;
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

function routerDoc(name, extra = {}) {
    return {
        version: 1,
        name,
        displayName: name,
        switching: "manual",
        routes: [{ name: "r", models: ["custom/flash"] }],
        ...extra,
    };
}

const DOC_ALFA = routerDoc("alfa");
const DOC_BETA = routerDoc("beta");
const ALFA_RAW = `${JSON.stringify(DOC_ALFA, null, 2)}\n`;
const BETA_RAW = `${JSON.stringify(DOC_BETA, null, 2)}\n`;
// La verdad más nueva que un tercero escribió sobre beta después del crash.
const NEWER_RAW = `${JSON.stringify(routerDoc("beta", { displayName: "más nuevo" }), null, 2)}\n`;

before(async () => {
    // #198: los seams de inyección están gateados tras esta env; sin ella son
    // no-op. El suite de crash-recovery necesita armar fallos, así que opta in.
    process.env.COPILOT_ROUTER_FS_INJECTION = "1";
    routing.setDefaultCatalogLoader(async () => stubCatalog);
    await mkdir(routersDir, { recursive: true });
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    clearInjectedFsFailure();
    delete process.env.COPILOT_ROUTER_FS_INJECTION;
    await removeTempDir(home);
});

async function reset() {
    clearInjectedFsFailure();
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    await mkdir(routersDir, { recursive: true });
    await writeFile(routerFile("alfa"), ALFA_RAW, "utf8");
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

async function exists(path) {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

/** Planta el journal de un rename alfa→beta como lo dejaría la muerte del proceso. */
async function plantJournal(content) {
    await writeFile(
        join(routersDir, ".rename-planted"),
        JSON.stringify({ from: "alfa", to: "beta", content, previous: ALFA_RAW }),
        "utf8"
    );
}

const renameAlfaToBeta = () => routing.saveRouter(DOC_BETA, { originalName: "alfa" });

// --------------------------------------------------------------------------
// 1) Fallo inyectado en la ESCRITURA DEL JOURNAL (punto 1 del camino).
// --------------------------------------------------------------------------

test("fallo al escribir el journal: sin staging, sin swap, routers idénticos", async () => {
    await reset();
    injectFsFailure("writeFile", ".rename-");
    await assert.rejects(renameAlfaToBeta, /inyección de fallo #180 en writeFile/);
    clearInjectedFsFailure();

    assert.deepEqual(await jsonFiles(), ["alfa.json"], "beta nunca apareció");
    assert.equal(await readFile(routerFile("alfa"), "utf8"), ALFA_RAW, "ni siquiera se hizo staging");
    assert.deepEqual(await journals(), [], "no quedó journal del intento fallido");
});

// --------------------------------------------------------------------------
// 2) Fallo inyectado en el STAGING (punto 2: writeAtomic del contenido nuevo
//    sobre la ruta vieja). El journal ya existe; ninguna byte nueva aterrizó.
// --------------------------------------------------------------------------

test("fallo al hacer staging: rollback, journal retirado, viejo intacto", async () => {
    await reset();
    injectFsFailure("rename", (tmp) => tmp.endsWith(".tmp") && tmp.startsWith(routerFile("alfa")));
    await assert.rejects(renameAlfaToBeta, /inyección de fallo #180 en rename/);
    clearInjectedFsFailure();

    assert.deepEqual(await jsonFiles(), ["alfa.json"], "beta nunca apareció");
    assert.equal(await readFile(routerFile("alfa"), "utf8"), ALFA_RAW, "alfa conserva sus bytes");
    assert.deepEqual(await journals(), [], "el camino de error retira el journal y el tmp");
});

// --------------------------------------------------------------------------
// 3) Fallo inyectado en el RENAME DE COMMIT (punto 3: alfa.json → beta.json).
//    El staging aterrizó pero el swap falla: rollback y journal retirado.
// --------------------------------------------------------------------------

test("fallo en el rename de commit: staged revertido, journal retirado, sin beta", async () => {
    await reset();
    // El rename de commit es el swap alfa.json → beta.json: se reconoce porque
    // el origen ya no es un tmp de writeAtomic sino el fichero del router viejo.
    injectFsFailure("rename", (src) => src === routerFile("alfa"));
    await assert.rejects(renameAlfaToBeta, /inyección de fallo #180 en rename/);
    clearInjectedFsFailure();

    assert.deepEqual(await jsonFiles(), ["alfa.json"]);
    assert.equal(await readFile(routerFile("alfa"), "utf8"), ALFA_RAW, "rollback: alfa recupera sus bytes");
    assert.deepEqual(await journals(), [], "el journal del intento fallido se retira");
    assert.equal(await exists(routerFile("beta")), false);
});

// --------------------------------------------------------------------------
// 4) Muerte del proceso en cada estado intermedio tmp→final: la siguiente
//    reconciliación (o cualquier mutación, hook #178) converge el directorio.
// --------------------------------------------------------------------------

test("crash tras escribir el journal, antes del staging: se abandona, viejo intacto", async () => {
    await reset();
    await plantJournal(BETA_RAW);

    await routing.reconcileRouters();

    assert.deepEqual(await jsonFiles(), ["alfa.json"]);
    assert.equal(await readFile(routerFile("alfa"), "utf8"), ALFA_RAW);
    assert.equal(await exists(routerFile("beta")), false);
    assert.deepEqual(await journals(), []);
});

test("crash entre staging y rename: la siguiente mutación completa el swap", async () => {
    await reset();
    await writeFile(routerFile("alfa"), BETA_RAW, "utf8"); // staging aterrizado
    await plantJournal(BETA_RAW);

    // Sin llamada explícita de recovery: saveRouter reconcilia en su primer paso.
    await routing.saveRouter(routerDoc("gamma"));

    assert.deepEqual(await jsonFiles(), ["beta.json", "gamma.json"]);
    assert.equal(await readFile(routerFile("beta"), "utf8"), BETA_RAW);
    assert.deepEqual(await journals(), [], "el journal huérfano se consumó en la mutación");
});

test("crash tras el rename, antes de retirar el journal: recovery solo lo retira", async () => {
    await reset();
    await rm(routerFile("alfa"), { force: true });
    await writeFile(routerFile("beta"), BETA_RAW, "utf8");
    await plantJournal(BETA_RAW);

    await routing.reconcileRouters();

    assert.deepEqual(await jsonFiles(), ["beta.json"]);
    assert.equal(await readFile(routerFile("beta"), "utf8"), BETA_RAW);
    assert.deepEqual(await journals(), []);
});

test("recovery idempotente: reconciliar dos veces el mismo crash no cambia nada", async () => {
    await reset();
    await writeFile(routerFile("alfa"), BETA_RAW, "utf8");
    await plantJournal(BETA_RAW);

    const first = await routing.reconcileRouters();
    const second = await routing.reconcileRouters();

    assert.equal(second.revision, first.revision, "segunda pasada: no-op");
    assert.deepEqual(second.routers.map((r) => r.name), ["beta"]);
    assert.deepEqual(await journals(), []);
});

// --------------------------------------------------------------------------
// 5) Guard newer-truth de #180: el rename de replay solo puede completarse si
//    el destino está ausente o lleva ya el contenido staged; un journal
//    obsoleto nunca puede destruir un estado más nuevo.
// --------------------------------------------------------------------------

test("journal obsoleto con beta más nuevo: se abandona sin renombrar sobre él", async () => {
    await reset();
    await writeFile(routerFile("alfa"), BETA_RAW, "utf8"); // staged coincidente
    await writeFile(routerFile("beta"), NEWER_RAW, "utf8"); // verdad posterior más nueva
    await plantJournal(BETA_RAW);

    const { routers } = await routing.reconcileRouters();

    assert.deepEqual(await journals(), [], "el journal obsoleto se retira");
    assert.equal(await readFile(routerFile("beta"), "utf8"), NEWER_RAW, "el rename no pisó la verdad nueva");
    assert.deepEqual(await jsonFiles(), ["alfa.json", "beta.json"]);
    assert.equal(await readFile(routerFile("alfa"), "utf8"), BETA_RAW, "el staged se queda bajo el nombre viejo");
    // El staged sigue bajo el nombre viejo: loadRouters lo expone con el name
    // interno del doc ("beta"), no con el nombre de fichero.
    assert.deepEqual(routers.map((r) => r.displayName).sort(), ["beta", "más nuevo"]);
});

test("guard newer-truth también vía mutación: el save posterior respeta el beta nuevo", async () => {
    await reset();
    await writeFile(routerFile("alfa"), BETA_RAW, "utf8");
    await writeFile(routerFile("beta"), NEWER_RAW, "utf8");
    await plantJournal(BETA_RAW);

    await routing.saveRouter(routerDoc("gamma")); // reconcilia antes de mutar

    assert.equal(await readFile(routerFile("beta"), "utf8"), NEWER_RAW, "la reconciliación del save no renombró");
    assert.deepEqual(await jsonFiles(), ["alfa.json", "beta.json", "gamma.json"]);
    assert.deepEqual(await journals(), []);
});

// --------------------------------------------------------------------------
// 6) #198: sin la env COPILOT_ROUTER_FS_INJECTION=1 los seams son no-op.
//    Un importador directo no puede armar un fallo en runtime de usuario.
// --------------------------------------------------------------------------

test("sin env, injectFsFailure es no-op: la operación inyectada sigue teniendo éxito", async () => {
    await reset();
    // Desactivamos el seam explícitamente aunque el hook lo haya activado.
    delete process.env.COPILOT_ROUTER_FS_INJECTION;
    try {
        // Mismo arm que el test (1) de arriba, que con env SÍ lanza EIO.
        injectFsFailure("writeFile", ".rename-");
        await renameAlfaToBeta(); // no debe rechazar: el seam está gateado

        assert.deepEqual(await jsonFiles(), ["beta.json"], "el rename completó con éxito");
        assert.ok(await exists(routerFile("beta")), "beta quedó escrito");
        assert.deepEqual(await journals(), [], "sin journal huérfano");
    } finally {
        process.env.COPILOT_ROUTER_FS_INJECTION = "1";
    }
});

// Tests del endurecimiento de persistencia (issue #167):
//
// 1) TOCTOU de baseRevision: el check y la escritura forman ahora un único paso
//    serializado (mutex interno de mutaciones). Dos saveRouter simultáneos con la
//    misma baseRevision → exactamente uno aterriza y el resto recibe 412.
// 2) Rename transaccional (marker + swap por la ruta vieja): los dos nombres no
//    coexisten nunca y, si el proceso muere a mitad, el journal ".rename-*" deja
//    el estado recuperable: reconcileRouters() (y cualquier mutación) completa el
//    swap o lo abandona de forma determinista. Los fallos in-process se inyectan
//    de forma determinista (renaming sobre un directorio bloqueado), sin sleeps.
//
// Aislamiento igual que atomic-write.test.mjs: COPILOT_HOME se fija antes del
// import; sin servidor HTTP, las funciones de routing.mjs son el contrato real.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-167-"));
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

const routersDir = routing.ROUTERS_DIR;
const routersBakDir = routing.ROUTERS_BAK_DIR;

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

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    await removeTempDir(home);
});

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

async function reset() {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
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

const routerFile = (name) => join(routersDir, `${name}.json`);

// --------------------------------------------------------------------------
// 1) TOCTOU: la comprobación de revisión vive dentro del paso serializado.
// --------------------------------------------------------------------------

test("dos saveRouter simultáneos con la misma baseRevision: exactamente uno aterriza", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    const base = await routing.routersRevision();

    const results = await Promise.allSettled([
        routing.saveRouter(routerDoc("beta"), { baseRevision: base }),
        routing.saveRouter(routerDoc("gamma"), { baseRevision: base }),
    ]);
    const wins = results.filter((r) => r.status === "fulfilled");
    const losses = results.filter((r) => r.status === "rejected");
    assert.equal(wins.length, 1, "un único ganador por revisión optimista");
    assert.equal(losses.length, 1);
    const error = losses[0].reason;
    assert.equal(error.status, 412, "el perdedor recibe 412, no un éxito silencioso");
    // El 412 describe el estado ya post-ganador: la ventana leer-escribir desapareció.
    assert.equal(error.revision, wins[0].value.revision);
    const names = (await routing.loadRouters()).map((r) => r.name).sort();
    assert.deepEqual(names.length, 2);
    assert.ok(names.includes("alfa"));
    assert.ok(names.includes("beta") !== names.includes("gamma"), "solo el ganador escribió su fichero");
    // El fichero del perdedor no existe: su mutación fue rechazada, no aplicada.
    const loserName = names.includes("beta") ? "gamma" : "beta";
    assert.equal(await exists(routerFile(loserName)), false);
});

test("seis saveRouter simultáneos con la misma baseRevision: uno gana, cinco 412", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    const base = await routing.routersRevision();
    const docs = ["b1", "b2", "b3", "b4", "b5", "b6"].map((n) => routerDoc(n));
    const results = await Promise.allSettled(
        docs.map((doc) => routing.saveRouter(doc, { baseRevision: base }))
    );
    const wins = results.filter((r) => r.status === "fulfilled");
    const losses = results.filter((r) => r.status === "rejected");
    assert.equal(wins.length, 1, "exactamente uno aterriza");
    assert.equal(losses.length, 5);
    for (const loss of losses) {
        assert.equal(loss.reason?.status, 412, "los demás reciben 412");
    }
    const writers = ["b1", "b2", "b3", "b4", "b5", "b6"].map((n) => `${n}.json`);
    const landed = (await jsonFiles()).filter((f) => writers.includes(f));
    assert.deepEqual(landed.length, 1, "solo el ganador deja fichero");
    assert.ok((await jsonFiles()).includes("alfa.json"));
    assert.deepEqual(await journals(), [], "sin restos de journal");
});

test("save y delete simultáneos con la misma baseRevision: el 412 vale para la operación perdedora", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    await routing.saveRouter(routerDoc("beta"));
    const base = await routing.routersRevision();
    const results = await Promise.allSettled([
        routing.saveRouter(routerDoc("gamma"), { baseRevision: base }),
        routing.deleteRouter("alfa", { baseRevision: base }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason?.status, 412);
    // Estado final coherente con el ganador, nunca una mezcla.
    const names = (await routing.loadRouters()).map((r) => r.name).sort();
    if (results[0].status === "fulfilled") {
        assert.deepEqual(names, ["alfa", "beta", "gamma"]);
    } else {
        assert.deepEqual(names, ["beta"]);
    }
});

// --------------------------------------------------------------------------
// 2) Rename transaccional: sin coexistencia y recuperable ante muerte a mitad.
// --------------------------------------------------------------------------

test("el rename no deja coexistencia: el nombre nuevo aparece al desaparecer el viejo", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    const prevRaw = await readFile(routerFile("alfa"), "utf8");
    await routing.saveRouter(routerDoc("beta"), { originalName: "alfa" });
    // Comprobaciones de comportamiento observable (no fuente): el swap del rename
    // deja el estado correcto sin leer rename-journal.mjs (#600).
    assert.deepEqual(await jsonFiles(), ["beta.json"], "solo el nombre nuevo queda en disco");
    assert.equal(await exists(routerFile("alfa")), false, "el nombre viejo desapareció: sin coexistencia");
    assert.deepEqual(await journals(), [], "el journal se consumió tras el rename");
    const betaRaw = await readFile(routerFile("beta"), "utf8");
    assert.notEqual(betaRaw, prevRaw, "el rename mueve el contenido nuevo, no el viejo");
    const betaDoc = JSON.parse(betaRaw);
    assert.equal(betaDoc.name, "beta", "el destino contiene la identidad nueva, no la vieja");
    // La API pública refleja el rename: alfa fuera, beta dentro.
    const names = (await routing.loadRouters()).map((r) => r.name);
    assert.deepEqual(names, ["beta"]);
});

test("rename sobre un destino pre-existente: el swap lo sobrescribe atómicamente", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    // Un destino pre-existente con contenido distinto (placeholder "stale").
    const staleRaw = `${JSON.stringify(routerDoc("beta", { displayName: "stale" }), null, 2)}\n`;
    await writeFile(routerFile("beta"), staleRaw, "utf8");
    await routing.saveRouter(routerDoc("beta"), { originalName: "alfa" });
    // El rename sobrescribe el destino pre-existente con el contenido nuevo.
    assert.deepEqual(await jsonFiles(), ["beta.json"], "destino sobrescrito, origen retirado");
    assert.deepEqual(await journals(), [], "journal consumido");
    const betaDoc = JSON.parse(await readFile(routerFile("beta"), "utf8"));
    assert.notEqual(betaDoc.displayName, "stale", "el contenido pre-existente fue sobrescrito");
    assert.equal(betaDoc.name, "beta");
    const names = (await routing.loadRouters()).map((r) => r.name);
    assert.deepEqual(names, ["beta"], "sin duplicado alfa/beta tras sobrescribir");
});

test("rename interrumpido entre staging y move: recovery completa el swap", async () => {
    await reset();
    await mkdir(routersDir, { recursive: true });
    const oldRaw = `${JSON.stringify(routerDoc("alfa"), null, 2)}\n`;
    const newRaw = `${JSON.stringify(routerDoc("beta"), null, 2)}\n`;
    // Muerte simulada justo después de escribir el contenido nuevo en la ruta vieja.
    await writeFile(routerFile("alfa"), newRaw, "utf8"); // staging landed sobre el viejo
    await writeFile(join(routersDir, ".rename-crash1"), JSON.stringify({ from: "alfa", to: "beta", content: newRaw, previous: oldRaw }), "utf8");

    const out = await routing.reconcileRouters();
    assert.deepEqual(await jsonFiles(), ["beta.json"]);
    assert.deepEqual(await journals(), [], "el journal se consume al completar");
    assert.deepEqual(out.routers.map((r) => r.name), ["beta"]);
});

test("rename interrumpido antes del staging: recovery abandona y preserva el viejo", async () => {
    await reset();
    await mkdir(routersDir, { recursive: true });
    const oldRaw = `${JSON.stringify(routerDoc("alfa"), null, 2)}\n`;
    const newRaw = `${JSON.stringify(routerDoc("beta"), null, 2)}\n`;
    await writeFile(routerFile("alfa"), oldRaw, "utf8");
    await writeFile(join(routersDir, ".rename-crash2"), JSON.stringify({ from: "alfa", to: "beta", content: newRaw, previous: oldRaw }), "utf8");

    await routing.reconcileRouters();
    assert.deepEqual(await jsonFiles(), ["alfa.json"]);
    assert.equal(await readFile(routerFile("alfa"), "utf8"), oldRaw, "el viejo conserva sus bytes");
    assert.equal(await exists(routerFile("beta")), false, "el rename nunca se convirtió en verdad visible");
    assert.deepEqual(await journals(), []);
});

test("rename interrumpido tras el move: recovery solo retira el journal", async () => {
    await reset();
    await mkdir(routersDir, { recursive: true });
    const newRaw = `${JSON.stringify(routerDoc("beta"), null, 2)}\n`;
    const oldRaw = `${JSON.stringify(routerDoc("alfa"), null, 2)}\n`;
    await writeFile(routerFile("beta"), newRaw, "utf8");
    await writeFile(join(routersDir, ".rename-crash3"), JSON.stringify({ from: "alfa", to: "beta", content: newRaw, previous: oldRaw }), "utf8");

    await routing.reconcileRouters();
    assert.deepEqual(await jsonFiles(), ["beta.json"]);
    assert.equal(await readFile(routerFile("beta"), "utf8"), newRaw);
    assert.deepEqual(await journals(), []);
});

test("rename cuyo viejo ya no existía: recovery recrea el nuevo (create-only)", async () => {
    await reset();
    await mkdir(routersDir, { recursive: true });
    const newRaw = `${JSON.stringify(routerDoc("beta"), null, 2)}\n`;
    // Journal de un rename desde un nombre que ya no estaba en disco.
    await writeFile(join(routersDir, ".rename-crash4"), JSON.stringify({ from: "zeta", to: "beta", content: newRaw, previous: null }), "utf8");

    await routing.reconcileRouters();
    assert.deepEqual(await jsonFiles(), ["beta.json"]);
    assert.equal(await readFile(routerFile("beta"), "utf8"), newRaw, "se recrea el contenido que el rename llevaba");
    assert.deepEqual(await journals(), []);
});

test("journal corrupto o con nombres inseguros se descarta sin tocar routers (#162)", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    const base = await routing.routersRevision();
    await writeFile(join(routersDir, ".rename-broken"), "esto-no-es-json", "utf8");
    await writeFile(
        join(routersDir, ".rename-evil"),
        JSON.stringify({ from: "../escape", to: "nul", content: "x" }),
        "utf8"
    );

    await routing.reconcileRouters();
    assert.deepEqual(await jsonFiles(), ["alfa.json"]);
    assert.deepEqual(await journals(), [], "ambos journals se retiran");
    assert.equal(await exists(join(routersDir, "nul.json")), false, "nul.json no se toca jamás");
    assert.equal(await exists(join(routersDir, "..", "escape.json")), false, "sin traversal en recovery");
    assert.equal(await routing.routersRevision(), base, "la revisión no cambia por los journals");
});

test("cualquier mutación reconcilia antes de actuar: el estado muerto a mitad se resuelve sola", async () => {
    await reset();
    await mkdir(routersDir, { recursive: true });
    const oldRaw = `${JSON.stringify(routerDoc("alfa"), null, 2)}\n`;
    const stagedRaw = `${JSON.stringify(routerDoc("beta"), null, 2)}\n`;
    await writeFile(routerFile("alfa"), stagedRaw, "utf8");
    await writeFile(join(routersDir, ".rename-pending"), JSON.stringify({ from: "alfa", to: "beta", content: stagedRaw, previous: oldRaw }), "utf8");

    // Sin llamada explícita de recovery: un save posterior aterriza sobre el estado ya completo.
    await routing.saveRouter(routerDoc("gamma"));
    assert.deepEqual((await routing.loadRouters()).map((r) => r.name).sort(), ["beta", "gamma"]);
    assert.deepEqual(await journals(), []);
    // El snapshot del save capturó el estado post-recovery: undo lo revierte.
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name), ["beta"]);
});

test("fallo inyectado a mitad del rename: error visible y estado idéntico al previo", async () => {
    await reset();
    await routing.saveRouter(routerDoc("alfa"));
    const prevRaw = await readFile(routerFile("alfa"), "utf8");
    const base = await routing.routersRevision();
    // El move final falla de forma determinista: beta.json es un directorio y
    // rename() sobre un directorio existente no es un swap de ficheros.
    await mkdir(routerFile("beta"), { recursive: true });
    try {
        await assert.rejects(() =>
            routing.saveRouter(routerDoc("beta"), { originalName: "alfa", baseRevision: base })
        );
        assert.equal(await readFile(routerFile("alfa"), "utf8"), prevRaw, "rollback: alfa recupera sus bytes");
        assert.deepEqual(await journals(), [], "el journal del intento fallido se retira");
        // Sin marker de undo: el rename fallido no deja un paso de undo fantasma.
        assert.equal(await exists(join(routersBakDir, ".last-rename")), false);
        assert.deepEqual((await routing.loadRouters()).map((r) => r.name), ["alfa"]);
    } finally {
        await rm(routerFile("beta"), { recursive: true, force: true });
    }
});

test("dos renames simultáneos con la misma baseRevision: un 200 y un 412", async () => {
    await reset();
    const saved = await routing.saveRouter(routerDoc("alfa"));
    const base = saved.revision;
    const outcomes = await Promise.all([
        routing.saveRouter(routerDoc("beta"), { originalName: "alfa", baseRevision: base }).then(
            () => "ok",
            (e) => e.status ?? "error"
        ),
        routing.saveRouter(routerDoc("gamma"), { originalName: "alfa", baseRevision: base }).then(
            () => "ok",
            (e) => e.status ?? "error"
        ),
    ]);
    assert.deepEqual([...outcomes].sort(), [412, "ok"], "exactamente un rename gana la carrera");
    const names = (await routing.loadRouters()).map((r) => r.name);
    assert.equal(names.length, 1, "el perdedor no deja fichero ni duplicado");
    assert.ok(names[0] === "beta" || names[0] === "gamma");
    assert.deepEqual(await jsonFiles(), [`${names[0]}.json`]);
    assert.deepEqual(await journals(), [], "sin journals pendientes tras la carrera");
});

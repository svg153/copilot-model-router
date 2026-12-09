// Issue #854: la rama de fallo de la cuarentena (#843, PR #849) debe abortar
// save/undo — sin pérdida silenciosa de datos.
//
// routing-corrupt-startup.test.mjs cubre la cuarentena exitosa; aquí se cubre
// la otra mitad: si copiar los bytes corruptos a routing.json.corrupt FALLA
// (p. ej. la ruta está ocupada por un directorio y copyFile rechaza), el error
// se propaga y la operación completa se aborta ANTES de cualquier escritura:
// los bytes de routing.json quedan intactos y no se crea ni contamina .bak.
// Mismo aislamiento de COPILOT_HOME que el resto de tests de persistencia:
// directorio temporal, import tras fijar el entorno, catálogo stub inyectado.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

const home = await mkdtemp(join(tmpdir(), "model-router-854-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const routing = await import("../routing.mjs");
const { ROUTING_BAK_FILE, ROUTING_CORRUPT_FILE, ROUTING_FILE } = await import("../persistence/paths.mjs");

// JSON truncado a mitad: parseRouting lo rechaza, así que cualquier escritura
// sobre él pasa por la rama de cuarentena (#843).
const CORRUPT_RAW = '{"version": 1, "roles": {';

const VALID_BAK = JSON.stringify({
    version: 1,
    roles: { plan: { model: "custom/plan", effort: "high" } },
    subagents: { agents: {} },
}, null, 2);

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
    fetchedAt: "2026-12-09T00:00:00.000Z",
};

before(() => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    await rm(ROUTING_CORRUPT_FILE, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
});

/** Ocupa la ruta de cuarentena con un directorio: copyFile(routing.json, dir)
 * rechaza en todas las plataformas (EISDIR en Linux, EPERM en Windows). */
async function blockQuarantine() {
    await rm(ROUTING_CORRUPT_FILE, { recursive: true, force: true });
    await mkdir(ROUTING_CORRUPT_FILE, { recursive: true });
}

/** El error propagado debe ser el fs real, con su código, no un ClientError
 * que lo tape (no swallowed). */
function assertPropagatedFsError(err) {
    assert.ok(err instanceof Error, "el error de fs se propaga como Error");
    assert.equal(typeof err.code, "string");
    assert.ok(err.code.length > 0, `el error lleva un código de fs claro (${err.code}) y no se traga`);
    assert.ok(!(err instanceof routing.ClientError), "no es un ClientError que enmascare el fallo de cuarentena");
    return true;
}

// --------------------------------------------------------------------------
// 1) save: la cuarentena imposible aborta el guardado sin tocar nada.
// --------------------------------------------------------------------------

test("saveRouting con cuarentena no escribible: rechaza, routing.json intacto y sin .bak nuevo", async () => {
    await writeFile(ROUTING_FILE, CORRUPT_RAW, "utf8");
    await rm(ROUTING_BAK_FILE, { force: true });
    await blockQuarantine();

    await assert.rejects(
        () => routing.saveRouting({ roles: { plan: { model: "custom/flash", effort: "high" } } }, stubCatalog),
        assertPropagatedFsError,
    );

    // Cero pérdida silenciosa: los bytes originales siguen ahí, byte a byte…
    assert.equal(await readFile(ROUTING_FILE, "utf8"), CORRUPT_RAW);
    // …el guardado se abortó antes de crear .bak…
    await assert.rejects(() => readFile(ROUTING_BAK_FILE, "utf8"), "no se crea routing.json.bak: save abortado");
    // …y la ruta de cuarentena sigue ocupada (la operación no la pisa).
    const st = await stat(ROUTING_CORRUPT_FILE);
    assert.ok(st.isDirectory(), "la ruta de cuarentena no fue sobrescrita");
});

// --------------------------------------------------------------------------
// 2) undo: la cuarentena imposible también aborta el deshacer.
// --------------------------------------------------------------------------

test("undoRouting con cuarentena no escribible: rechaza y ni routing.json ni el .bak bueno se tocan", async () => {
    await writeFile(ROUTING_FILE, CORRUPT_RAW, "utf8");
    await writeFile(ROUTING_BAK_FILE, VALID_BAK, "utf8");
    await blockQuarantine();

    await assert.rejects(() => routing.undoRouting(stubCatalog), assertPropagatedFsError);

    assert.equal(await readFile(ROUTING_FILE, "utf8"), CORRUPT_RAW, "undo abortado: routing.json conserva los bytes corruptos");
    assert.equal(await readFile(ROUTING_BAK_FILE, "utf8"), VALID_BAK, "el .bak bueno no se toca cuando falla la cuarentena");
});

// --------------------------------------------------------------------------
// 3) Control: liberando la ruta, el mismo guardado sí progresa. Demuestra que
// el rechazo de (1)/(2) lo causaba la cuarentena bloqueada, no otro impedimento.
// --------------------------------------------------------------------------

test("control: liberada la ruta de cuarentena, el mismo guardado cuarentena y escribe", async () => {
    await writeFile(ROUTING_FILE, CORRUPT_RAW, "utf8");
    await rm(ROUTING_BAK_FILE, { force: true });
    await rm(ROUTING_CORRUPT_FILE, { recursive: true, force: true });

    const next = await routing.saveRouting({ roles: { plan: { model: "custom/flash", effort: "high" } } }, stubCatalog);
    assert.equal(next.roles.plan.model, "custom/flash");
    assert.equal(JSON.parse(await readFile(ROUTING_FILE, "utf8")).roles.plan.model, "custom/flash");
    assert.equal(await readFile(ROUTING_CORRUPT_FILE, "utf8"), CORRUPT_RAW, "los bytes corruptos quedan cuarentenados antes de sobrescribir");
});

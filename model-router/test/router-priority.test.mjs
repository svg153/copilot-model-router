// Tests para la prioridad explícita de routers (issue #746): el campo
// opcional `priority` (entero >= 0) que materializa el orden de la lista del
// tab routers. Cubre la validación en normalizeRouterDoc y el round-trip
// saveRouter → loadRouters (el servidor ya no ordena solo por nombre de
// fichero: ordena por priority y, sin priority, por nombre después).
//
// Aislamiento igual que routing-routers.test.mjs: COPILOT_HOME se fija antes
// del import para que ROUTERS_DIR resuelva a un directorio desechable.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-priority-"));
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

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({
            providers: [
                {
                    name: "custom",
                    models: [{ id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" }],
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

const routerDoc = (name, extra = {}) => ({
    version: 1,
    name,
    switching: "manual",
    routes: [{ name: "solo", models: ["custom/flash"] }],
    ...extra,
});

// --- normalizeRouterDoc: validación del campo priority -----------------------

test("normalizeRouterDoc passes a valid priority through untouched", () => {
    const doc = routing.normalizeRouterDoc(routerDoc("prio-ok", { priority: 3 }), [], { strictModels: false });
    assert.equal(doc.priority, 3);
    assert.equal(doc.name, "prio-ok");
});

test("normalizeRouterDoc accepts priority 0", () => {
    const doc = routing.normalizeRouterDoc(routerDoc("prio-zero", { priority: 0 }), [], { strictModels: false });
    assert.equal(doc.priority, 0);
});

test("normalizeRouterDoc omits priority when the doc has none", () => {
    const doc = routing.normalizeRouterDoc(routerDoc("prio-none"), [], { strictModels: false });
    assert.equal("priority" in doc, false);
});

for (const bad of [-1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
    test(`normalizeRouterDoc rejects priority ${String(bad)} with a ClientError`, () => {
        assert.throws(
            () => routing.normalizeRouterDoc(routerDoc("prio-bad", { priority: bad }), [], { strictModels: false }),
            (error) => {
                assert.equal(error.name, "ClientError");
                assert.equal(error.message, "El router «prio-bad»: priority debe ser un entero >= 0.");
                assert.doesNotMatch(error.message, /\s{2,}/);
                return true;
            }
        );
    });
}

// --- round-trip: saveRouter → loadRouters mantiene el orden ------------------

test("loadRouters returns routers ordered by explicit priority, not by filename", async () => {
    // Se guardan en orden alfabético inverso: sin el priority explícito la
    // lista vendría "alpha" primero (orden de fichero); con él manda 1/2/3.
    await routing.saveRouter(routerDoc("zulu", { priority: 3 }));
    await routing.saveRouter(routerDoc("mike", { priority: 2 }));
    await routing.saveRouter(routerDoc("alpha", { priority: 1 }));

    const loaded = await routing.loadRouters();
    assert.deepEqual(loaded.map((router) => router.name), ["alpha", "mike", "zulu"]);
    assert.deepEqual(loaded.map((router) => router.priority), [1, 2, 3]);
});

test("routers without priority keep the filename order after prioritized ones", async () => {
    await routing.saveRouter(routerDoc("legacy-b"));
    await routing.saveRouter(routerDoc("legacy-a"));

    const loaded = await routing.loadRouters();
    const names = loaded.map((router) => router.name);
    // Priorizados primero (orden por priority), legacy después por fichero.
    assert.deepEqual(names, ["alpha", "mike", "zulu", "legacy-a", "legacy-b"]);
});

test("a reorder (new priorities over existing names) round-trips through save → load", async () => {
    // "zulu" pasa a priority 1: el guardado sobre un router existente debe
    // reordenar la lista sin renombrar ni duplicar ficheros.
    await routing.saveRouter(routerDoc("zulu", { priority: 1 }));
    await routing.saveRouter(routerDoc("alpha", { priority: 2 }));
    await routing.saveRouter(routerDoc("mike", { priority: 3 }));

    const loaded = await routing.loadRouters();
    assert.deepEqual(loaded.map((router) => router.name), ["zulu", "alpha", "mike", "legacy-a", "legacy-b"]);
    for (const router of loaded.slice(0, 3)) {
        assert.equal(Number.isSafeInteger(router.priority) && router.priority >= 0, true);
    }
});

// Issue #962: end-to-end coverage over the REAL loopback server for the
// model comparator panel (GET /compare/models, issue #943 + trend #961). It
// complements compare.test.mjs (which pins the pure merge + handler contract
// with mocks) by exercising the flow through startServer exactly like
// e2e-import-history.test.mjs does for #941:
//
//   1. Camino feliz: abrir el panel comparador → GET /compare/models con
//      token → 200 no-store con una fila por modelo del catálogo
//      (id/label/vendor/cost/latencyMs/trend) y probe OFF → latencyMs null
//      (el renderer lo muestra como «n/d»).
//   2. La sonda en vivo (#919) aporta latencyMs a la fila medida.
//   3. 401 curado sin token o con token inválido (mismo contrato que
//      /routers/history).
//   4. Kill-switch por proveedor (MODEL_ROUTER_DISABLED_PROVIDERS, #643):
//      las filas del proveedor desactivado desaparecen del comparador y la
//      reacción al reactivarlo devuelve el catálogo completo.
//
// Everything runs in a throwaway COPILOT_HOME that is removed on exit; the
// user's real files are never touched and no secret is logged.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// COPILOT_HOME must be set before routing.mjs resolves ARTIFACT_DIR.
const home = await mkdtemp(join(tmpdir(), "model-router-e2e-compare-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    `${JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    }, null, 2)}\n`,
);

const { startServer } = await import("../server.mjs");
const { recordLatencySnapshot, resetFailoverTrailStore } = await import("../failover-trail-store.mjs");

const STUB_CATALOG = {
    providers: [
        {
            id: "custom",
            label: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid", cost: { input: 3, output: 15 } },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
        {
            id: "other",
            label: "other",
            name: "other",
            models: [
                { id: "other/one", label: "One", vendor: "other", tier: "low", cost: { input: 0.1, output: 0.2 } },
            ],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-10T00:00:00.000Z",
};

const serverErrors = [];
let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => STUB_CATALOG,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: (error) => serverErrors.push(error?.stack ?? String(error)),
    });
});

after(async () => {
    resetFailoverTrailStore();
    delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    await closeServer(entry);
    await removeTempDir(home);
});

async function getCompare(token) {
    const headers = {};
    if (token) headers["X-Router-Token"] = token;
    // entry.url termina en «/» (server.mjs), así que la ruta viaja sin slash
    // inicial, igual que en e2e-import-history.test.mjs.
    const res = await fetch(`${entry.url}compare/models`, { headers });
    // Raw text so the leak assertions inspect exactly what the server sent
    // (issue #273 pattern), not a re-serialisation of the parsed JSON.
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* non-JSON bodies stay null */
    }
    return { res, json, text };
}

function rowById(models, id) {
    const row = models.find((m) => m.id === id);
    assert.ok(row, `la fila ${id} existe en el payload`);
    return row;
}

// ---------------------------------------------------------------------------
// Camino feliz: el panel pide /compare/models y renderiza una fila por modelo.
// ---------------------------------------------------------------------------

test("compare/models: camino feliz — una fila por modelo con id/label/vendor/cost, probe OFF (#962)", async () => {
    resetFailoverTrailStore();
    try {
        const { res, json, text } = await getCompare(entry.token);
        assert.equal(res.status, 200, `compare/models: ${text}`);
        assert.equal(res.headers.get("cache-control"), "no-store", "el payload del comparador es no-store (#107)");
        assert.equal(json.models.length, 3, "una fila por modelo del catálogo");

        const plan = rowById(json.models, "custom/plan");
        assert.equal(plan.label, "Plan");
        assert.equal(plan.vendor, "custom");
        assert.deepEqual(plan.cost, { input: 3, output: 15 }, "el coste del catálogo viaja en la fila");
        assert.equal(plan.latencyMs, null, "probe OFF → latencyMs null (el renderer lo pinta «n/d»)");
        assert.equal(plan.trend, null, "sin histórico persistido la tendencia es null");

        const flash = rowById(json.models, "custom/flash");
        assert.deepEqual(flash.cost, { input: null, output: null }, "un modelo sin coste viaja con nulls, nunca NaN");
        const one = rowById(json.models, "other/one");
        assert.deepEqual(one.cost, { input: 0.1, output: 0.2 });

        assert.ok(!text.includes(entry.token), "el payload no hace eco del token");
        assertNoPathLeak(text, "el cuerpo de /compare/models", [home]);
    } finally {
        resetFailoverTrailStore();
    }
});

test("compare/models: la sonda en vivo aporta latencyMs a la fila medida (#962)", async () => {
    resetFailoverTrailStore();
    try {
        recordLatencySnapshot([
            { model: "custom/plan", latencyMs: 812 },
            { model: "custom/flash", latencyMs: 1200 },
        ]);
        const { res, json } = await getCompare(entry.token);
        assert.equal(res.status, 200);
        assert.equal(rowById(json.models, "custom/plan").latencyMs, 812, "la fila medida lleva su latencia");
        assert.equal(rowById(json.models, "custom/flash").latencyMs, 1200);
        assert.equal(rowById(json.models, "other/one").latencyMs, null, "el modelo sin muestra sigue en «n/d»");
    } finally {
        resetFailoverTrailStore();
    }
});

// ---------------------------------------------------------------------------
// Guardas: 401 curado y kill-switch por proveedor.
// ---------------------------------------------------------------------------

test("compare/models: 401 curado sin token y con token inválido (#962)", async () => {
    for (const token of [undefined, "wrong-token"]) {
        const { res, json, text } = await getCompare(token);
        assert.equal(res.status, 401, "GET /compare/models sin token válido es 401");
        assert.equal(res.headers.get("cache-control"), "no-store", "el 401 es no-store");
        assert.equal(json.code, "invalid-router-token", "el 401 lleva el código estable");
        assert.ok(!json.models, "el 401 no filtra el catálogo");
        assert.ok(!text.includes(entry.token), "el 401 no hace eco del token");
        assertNoPathLeak(text, "el cuerpo 401 de /compare/models", [home]);
    }
});

test("compare/models: el kill-switch por proveedor excluye sus filas y se revierte (#962)", async () => {
    resetFailoverTrailStore();
    try {
        // Kill-switch (#643): se lee por llamada, así que flippear la env toma
        // efecto en la siguiente petición sin redeploy — degradación suave.
        process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "custom";
        const killed = await getCompare(entry.token);
        assert.equal(killed.res.status, 200, `kill-switch: ${killed.text}`);
        assert.equal(killed.res.headers.get("cache-control"), "no-store");
        const ids = killed.json.models.map((m) => m.id);
        assert.deepEqual(ids, ["other/one"], "las filas del proveedor desactivado desaparecen del comparador");
        assert.ok(!killed.text.includes("custom/plan"), "el payload no deja rastro del proveedor matado");
        assertNoPathLeak(killed.text, "el cuerpo con kill-switch", [home]);

        // Reacción: se reactiva el proveedor y el comparador recupera el catálogo.
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        const restored = await getCompare(entry.token);
        assert.equal(restored.res.status, 200, "revert: " + restored.text);
        assert.equal(restored.json.models.length, 3, "el comparador recupera todas las filas");
    } finally {
        delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
        resetFailoverTrailStore();
    }
});

test("ningún flujo de #962 registró errores internos en el servidor", () => {
    assert.deepEqual(serverErrors, [], "un error registrado (500 silencioso) no debe escapar de estos flujos");
});

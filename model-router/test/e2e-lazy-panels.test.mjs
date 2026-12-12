// Issue #997: e2e sobre el servidor loopback REAL para el flujo de carga de
// chunks lazy de paneles (GET /panels/<name>.js, introduced in #942/#981).
// Cubre el contrato HTTP completo que el renderer espera de ensurePanelChunk:
//
//   1. Camino feliz: cada chunk del allowlist responde 200 con
//      Content-Type text/javascript y Cache-Control: no-store (el chunk nunca
//      se cachea: cambia cuando el entry se reconstruye).
//   2. El cuerpo es el código del renderer del panel (marcadores estables por
//      chunk) y no filtra rutas locales ni el token del servidor.
//   3. Fuera del allowlist (rutas inventadas, variantes de nombre, traversal
//      codificado) el servidor responde 404 curado {code:"not-found"} y el
//      cuerpo tampoco filtra nada.
//
// El apply encolado del lado renderer (queue → flush cuando el chunk aterriza)
// se prueba en renderer-flows/panels-queued-apply.test.mjs; este fichero fija
// la mitad HTTP del par (issue #997). Everything runs in a throwaway
// COPILOT_HOME that is removed on exit; no secret is logged.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// COPILOT_HOME must be set before routing.mjs resolves ARTIFACT_DIR.
const home = await mkdtemp(join(tmpdir(), "model-router-e2e-lazy-panels-"));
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
const { panelChunkNames } = await import("../server/panels-lazy.mjs");

const STUB_CATALOG = {
    providers: [
        {
            id: "custom",
            label: "custom",
            name: "custom",
            models: [{ id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" }],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-20T00:00:00.000Z",
};

// Marcadores estables por chunk: cada renderer declara estas funciones, así
// que el 200 confirma que sirvió EL panel correcto, no cualquier .js.
const CHUNK_MARKERS = {
    health: "renderRouterHealth",
    history: "loadRouterHistory",
    guide: "renderGuide",
    compare: "renderCompareTable",
    scene: "renderSceneLegend",
    benchPanel: "renderBenchTable",
    routers: "doApplyRouter",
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
    await closeServer(entry);
    await removeTempDir(home);
});

async function getChunk(path) {
    // entry.url termina en «/» (server.mjs), así que la ruta viaja sin slash
    // inicial, igual que en e2e-compare-panel.test.mjs. Los chunks lazy son
    // GET estáticos sin guard de token (#942): no se envía header.
    const res = await fetch(`${entry.url}${path}`);
    // Raw text para que las aserciones de fuga inspeccionen exactamente lo
    // que envió el servidor (patrón issue #273), no una re-serialización.
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* non-JSON bodies stay null */
    }
    return { res, json, text };
}

test("chunks lazy: cada nombre del allowlist responde 200 no-store con su código de panel (#997)", async () => {
    const names = panelChunkNames();
    assert.ok(names.length >= 7, `el allowlist sigue completo (${names.join(", ")})`);
    // Petición explícita por ruta pública (fuente de verdad del renderer):
    const publicPath = {
        health: "panels/health.js",
        history: "panels/history.js",
        guide: "panels/guide.js",
        compare: "panels/compare.js",
        scene: "panels/scene.js",
        benchPanel: "panels/bench-panel.js",
        routers: "panels/routers.js",
    };
    for (const [name, path] of Object.entries(publicPath)) {
        const { res, text } = await getChunk(path);
        assert.equal(res.status, 200, `GET /${path}: ${text}`);
        assert.ok(
            String(res.headers.get("content-type") || "").includes("text/javascript"),
            `GET /${path}: content-type javascript (${res.headers.get("content-type")})`,
        );
        assert.equal(res.headers.get("cache-control"), "no-store", `GET /${path}: el chunk es no-store`);
        assert.ok(text.includes(CHUNK_MARKERS[name]), `GET /${path}: sirve el renderer ${CHUNK_MARKERS[name]}`);
        assert.ok(!text.includes(entry.token), `GET /${path}: el chunk no hace eco del token`);
        assertNoPathLeak(text, `el cuerpo de /${path}`, [home]);
    }
});

test("chunks lazy: fuera del allowlist el servidor responde 404 curado sin filtrar rutas (#997)", async () => {
    const rejected = [
        "panels/nope.js",            // nombre inventado
        "panels/Routers.js",         // case-sensitive: el allowlist es exacto
        "panels/routersX.js",        // prefijo del nombre válido
        "panels/..%2frouters.js",    // traversal codificado: no se resuelve fuera del allowlist
        "panels/routers.js.map",     // sufijo wrong-extension
    ];
    for (const path of rejected) {
        const { res, json, text } = await getChunk(path);
        assert.equal(res.status, 404, `GET /${path}: fuera del allowlist es 404`);
        assert.equal(res.headers.get("cache-control"), "no-store", `GET /${path}: el 404 es no-store`);
        assert.equal(json && json.code, "not-found", `GET /${path}: código estable not-found`);
        assert.ok(!text.includes(entry.token), `GET /${path}: el 404 no hace eco del token`);
        assertNoPathLeak(text, `el cuerpo 404 de /${path}`, [home]);
    }
});

test("ningún flujo de #997 registró errores internos en el servidor", () => {
    assert.deepEqual(serverErrors, [], "un error registrado (500 silencioso) no debe escapar de estos flujos");
});

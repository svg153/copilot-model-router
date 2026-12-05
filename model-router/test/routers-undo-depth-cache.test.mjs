// Regresión issue #196: `notifyAfterPersist` ecoa la profundidad de la pila de
// undo de routers en cada guardado de routing (issue #181) para sincronizar el
// chip "Deshacer disponible: N". Antes cada eco hacía un escaneo completo de
// `routers.bak` (readdir + lectura por nivel) dentro del hot-path del save, aunque
// un guardado de routing nunca toca la pila de routers. Ahora el depth se cachea y
// solo se reescanea cuando una mutación de routers (save/delete/undo/reconcile) lo
// invalida.
//
// Aislamiento igual que routers-undo-stack.test.mjs: COPILOT_HOME se fija antes del
// import para que routing.mjs resuelva ROUTERS_DIR a un directorio desechable.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-depthcache-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/flash", effort: "low" } },
        subagents: { agents: {} },
    })
);

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
// Seams de test (solo en routing-persistence, no en la fachada): contador de
// escaneos + invalidación. Comparten la misma instancia de módulo que `routing`.
const { undoDepthScanStats, resetUndoDepthStats } = await import("../routing-persistence.mjs");

const routersDir = routing.ROUTERS_DIR;
const routersBakDir = routing.ROUTERS_BAK_DIR;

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

function routerDoc(name) {
    return {
        version: 1,
        name,
        displayName: name,
        switching: "manual",
        routes: [{ name: "r", models: ["custom/flash"] }],
    };
}

async function reset() {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
}

const postJson = async (path, body) => {
    const res = await fetch(`${entry.url}${path.replace(/^\//, "")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
};

test("dos saves de routing seguidos escanean routers.bak una sola vez", async () => {
    await reset();
    resetUndoDepthStats();
    const first = await postJson("/routing", { roles: { plan: { model: "custom/flash", effort: "low" } } });
    const second = await postJson("/routing", { roles: { plan: { model: "custom/think", effort: "high" } } });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const { scans, cached } = undoDepthScanStats();
    assert.equal(scans, 1, "el segundo guardado sirve la profundidad desde la caché: un solo escaneo");
    assert.equal(cached, 0, "sin routers la profundidad cacheada es 0 y ambos ecos coinciden");
});

test("una mutación de routers invalida la caché del save de routing", async () => {
    await reset();
    // Primer guardado no empuja nivel (carpeta vacía); el segundo deja depth = 1.
    await routing.saveRouter(routerDoc("alfa"));
    await routing.saveRouter(routerDoc("beta"));
    resetUndoDepthStats();
    const res = await postJson("/routing", { roles: { plan: { model: "custom/think", effort: "high" } } });
    assert.equal(res.status, 200);
    const afterSave = undoDepthScanStats();
    assert.equal(afterSave.scans, 1, "cache vacía tras el reset: el save reescanea una vez");
    assert.equal(afterSave.cached, 1, "refleja el nivel real de la pila, no un valor obsoleto");
    // Un segundo save de routing, sin mutar routers, vuelve a servirse de la caché.
    await postJson("/routing", { roles: { plan: { model: "custom/flash", effort: "low" } } });
    assert.equal(undoDepthScanStats().scans, 1, "el siguiente save no reescanea la pila");
});

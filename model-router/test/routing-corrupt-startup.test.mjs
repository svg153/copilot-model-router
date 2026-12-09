// Issue #843: modo seguro cuando routing.json está corrupto.
//
// Si routing.json no parsea (o no se puede leer) en el arranque, el servidor
// debe degradar con seguridad — valores por defecto o la última copia válida
// (.bak) — sin tumbarse, con un diagnóstico visible en el log local y sin
// destruir los bytes corruptos: cualquier escritura posterior los cuarentena
// en routing.json.corrupt antes de sobrescribirlos (ni un undo puede pisar el
// .bak bueno con basura). Mismo aislamiento de COPILOT_HOME que
// server-startup-reconcile.test.mjs: directorio temporal, import tras fijar el
// entorno, servidor loopback real sobre puerto efímero.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-843-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
const { ROUTING_BAK_FILE, ROUTING_CORRUPT_FILE, ROUTING_FILE } = await import("../persistence/paths.mjs");

// JSON truncado a mitad: parsea como nada, lee como algo.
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

const servers = [];

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    for (const entry of servers) await closeServer(entry);
    await removeTempDir(home);
});

/** Arranca el servidor real con los deps mínimos de producción y lo registra. */
async function boot() {
    const entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: () => {},
    });
    servers.push(entry);
    return entry;
}

/** Reacciona el aviso once-per-proceso (#843) y captura los console.warn. */
function captureWarns() {
    routing.resetInvalidPinWarnings();
    const warns = [];
    const original = console.warn;
    console.warn = (...args) => warns.push(args.join(" "));
    return {
        warns,
        async run(fn) {
            try {
                return await fn();
            } finally {
                console.warn = original;
            }
        },
    };
}

async function resetArtifacts(routingRaw, bakRaw = null) {
    if (routingRaw === null) await rm(ROUTING_FILE, { force: true });
    else await writeFile(ROUTING_FILE, routingRaw, "utf8");
    if (bakRaw === null) await rm(ROUTING_BAK_FILE, { force: true });
    else await writeFile(ROUTING_BAK_FILE, bakRaw, "utf8");
    await rm(ROUTING_CORRUPT_FILE, { force: true });
}

// --------------------------------------------------------------------------
// 1) Arranque en modo seguro: sin crash, defaults y diagnóstico visible.
// --------------------------------------------------------------------------

test("arranque con routing.json corrupto y sin copia: defaults + aviso, el servidor sigue vivo", async () => {
    await resetArtifacts(CORRUPT_RAW);
    const entry = await boot();

    const cap = captureWarns();
    await cap.run(async () => {
        const res = await fetch(new URL("/routing", entry.url));
        const body = await res.json();
        assert.equal(res.status, 200, "el arranque en modo seguro no devuelve error");
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.ok(body.routing && body.routing.roles, "se sirve una configuración válida (defaults)");
        assert.ok(Object.keys(body.routing.roles).length > 0, "los roles por defecto están presentes");

        // Diagnóstico claro, una vez, sin rutas absolutas.
        assert.equal(cap.warns.length, 1, "exactamente un aviso por proceso");
        assert.match(cap.warns[0], /routing\.json está dañado/);
        assert.match(cap.warns[0], /modo seguro/);
        assertNoPathLeak(cap.warns.join("\n"), "aviso de modo seguro", [home]);

        // El archivo corrupto no se toca en la ruta de lectura (no hay escritura en load).
        assert.equal(await readFile(ROUTING_FILE, "utf8"), CORRUPT_RAW);
    });

    // Segundo GET: el servidor sigue sirviendo (no crash, no estado envenenado).
    const res2 = await fetch(new URL("/routing", entry.url));
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.ok(body2.routing.roles.plan, "el modo seguro sigue sirviendo roles por defecto");
});

// --------------------------------------------------------------------------
// 2) Recuperación desde la copia de seguridad válida.
// --------------------------------------------------------------------------

test("arranque con routing.json corrupto y .bak válido: se restaura la última copia buena", async () => {
    await resetArtifacts(CORRUPT_RAW, VALID_BAK);
    const entry = await boot();

    const cap = captureWarns();
    await cap.run(async () => {
        const res = await fetch(new URL("/routing", entry.url));
        const body = await res.json();
        assert.equal(res.status, 200);
        assert.equal(
            body.routing.roles.plan.model,
            "custom/plan",
            "la lectura sirve el contenido del .bak, no los defaults"
        );
        assert.equal(cap.warns.length, 1);
        assert.match(cap.warns[0], /routing\.json\.bak/);
    });
});

// --------------------------------------------------------------------------
// 3) Sin pérdida silenciosa: la escritura cuarentena los bytes corruptos.
// --------------------------------------------------------------------------

test("guardado sobre un archivo corrupto: cuarentena en routing.json.corrupt antes de sobrescribir", async () => {
    await resetArtifacts(CORRUPT_RAW);
    const entry = await boot();

    const res = await fetch(new URL("/routing", entry.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-router-token": entry.token },
        body: JSON.stringify({ roles: { plan: { model: "custom/flash", effort: "high" } } }),
    });
    assert.equal(res.status, 200, "el guardado sobre estado corrupto funciona");

    // routing.json pasa a ser válido…
    const saved = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(saved.roles.plan.model, "custom/flash");
    // …y los bytes corruptos quedan conservados para inspección manual.
    assert.equal(await readFile(ROUTING_CORRUPT_FILE, "utf8"), CORRUPT_RAW);
});

// --------------------------------------------------------------------------
// 4) El undo tampoco puede pisar el .bak bueno con basura.
// --------------------------------------------------------------------------

test("undo con routing.json corrupto: cuarentena del corrupto y el .bak no se contamina", async () => {
    await resetArtifacts(CORRUPT_RAW, VALID_BAK);
    const entry = await boot();

    const res = await fetch(new URL("/undo", entry.url), {
        method: "POST",
        headers: { "x-router-token": entry.token },
    });
    assert.equal(res.status, 200, "el undo degrada con seguridad");
    const body = await res.json();
    assert.equal(body.routing.roles.plan.model, "custom/plan");
    // routing.json ya es el contenido bueno del .bak…
    assert.equal(JSON.parse(await readFile(ROUTING_FILE, "utf8")).roles.plan.model, "custom/plan");
    // …los bytes corruptos quedan cuarentenados…
    assert.equal(await readFile(ROUTING_CORRUPT_FILE, "utf8"), CORRUPT_RAW);
    // …y el .bak no recibe el JSON roto.
    let bakRaw = null;
    try {
        bakRaw = await readFile(ROUTING_BAK_FILE, "utf8");
    } catch {
        /* el undo puede consumir el .bak: lo importante es que no sea basura */
    }
    if (bakRaw !== null) assert.doesNotThrow(() => JSON.parse(bakRaw), "el .bak nunca contiene bytes corruptos");
});

// Issue #264: end-to-end lifecycle coverage over the REAL loopback server, kept
// as a node:test file so it runs inside `npm test` (not only via `npm run e2e`).
// It complements scripts/e2e.mjs: here the three flows the issue asked for are
// pinned as assertions that survive CI —
//
//   1. guardar routing.json → aplicar router → los pins persisten (reload desde
//      disco Y reinicio del proceso del servidor) → undo → restore.
//   2. 412 precondition sobre el guardado con la REVISIÓN REAL obsoleta (If-Match
//      style) en /routing y /routers/save, y que una revisión fresca sí pasa.
//   3. GET /catalog filtrable por proveedor sin fugas entre proveedores.
//
// Everything runs in a throwaway COPILOT_HOME that is removed on exit; the user's
// real files are never touched and no secret is logged.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// COPILOT_HOME must be set before routing.mjs resolves ARTIFACT_DIR.
const home = await mkdtemp(join(tmpdir(), "model-router-lifecycle-"));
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

// Two providers so the catalog can be filtered by manufacturer (flow 3). The
// custom provider carries every model the router below references, so apply
// resolves fully; "other" is only there to prove filtering excludes it.
const STUB_CATALOG = {
    providers: [
        {
            id: "custom",
            label: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                { id: "custom/strong", label: "Strong", vendor: "custom", tier: "high" },
            ],
        },
        {
            id: "other",
            label: "other",
            name: "other",
            models: [{ id: "other/big", label: "Big", vendor: "other", tier: "high" }],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};
// Router saves/loads validate model ids against the detected catalog.
routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);

const ROUTER = {
    version: 1,
    name: "lifecycle-demo",
    switching: "manual",
    routes: [
        { name: "deep-design", models: ["custom/plan"], effort: "high" },
        { name: "quick-edit", models: ["custom/flash"] },
    ],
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

async function get(path) {
    const res = await fetch(`${entry.url}${path}`);
    return { res, json: await res.json() };
}
async function post(path, body, urlToken) {
    const headers = { "Content-Type": "application/json" };
    if (urlToken) headers["X-Router-Token"] = urlToken;
    else headers["X-Router-Token"] = entry.token;
    const res = await fetch(`${entry.url}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body ?? {}),
    });
    // Issue #273: keep the raw text so the leak assertions inspect exactly what
    // the server sent, not a re-serialisation of the parsed JSON.
    const text = await res.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch {
        /* non-JSON error bodies stay null */
    }
    return { res, json, text };
}

test("flujo completo: guardar → aplicar → pins persisten (reload + reinicio) → undo → restore (#264)", async () => {
    // 1) guardar un router nuevo.
    const saved = await post("routers/save", ROUTER);
    assert.equal(saved.res.status, 200, `routers/save: ${JSON.stringify(saved.json)}`);

    // Un save de configuración previo deja un pin distinguible, para que el undo
    // posterior tenga a qué volver.
    const preApply = await post("routing", { roles: { plan: { model: "custom/strong", effort: "low" } } });
    assert.equal(preApply.res.status, 200, `routing save: ${JSON.stringify(preApply.json)}`);
    assert.equal(preApply.json.routing.roles.plan.model, "custom/strong");

    // 2) aplicar el router: pisa los pines de roles y marca activeRouter.
    const applied = await post("routers/apply", { name: ROUTER.name });
    assert.equal(applied.res.status, 200, `apply: ${JSON.stringify(applied.json)}`);
    assert.ok(Object.keys(applied.json.matched ?? {}).length, "apply matched at least one route");
    assert.deepEqual(applied.json.unresolved ?? [], [], "every route model resolved against the catalog");
    assert.equal(applied.json.routing.roles.plan.model, "custom/plan", "plan pinned by deep-design");

    // 3a) reload del estado: leer routing.json desde disco confirma que el pin no
    // vive solo en memoria.
    const reloaded = await routing.loadRouting();
    assert.equal(reloaded.roles.plan.model, "custom/plan", "el pin sobrevive a un reload desde disco");
    assert.equal(reloaded.activeRouter?.name, ROUTER.name, "activeRouter persistido en disco");

    // 3b) reinicio real del proceso del servidor: una segunda instancia sobre el
    // mismo COPILOT_HOME lee los mismos pines.
    let second;
    try {
        second = await startServer({
            fetchCatalog: async () => STUB_CATALOG,
            fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
            applySubagentSettings: async () => true,
            logError: (error) => serverErrors.push(`(restart) ${error?.stack ?? error}`),
        });
        // Issue #273: «after» is the node:test hook imported above; the local
        // response used to shadow it (harmless today, fragile on refactor).
        const afterState = await fetch(`${second.url}routing`);
        assert.equal(afterState.status, 200);
        assert.equal(afterState.headers.get("cache-control"), "no-store", "la lectura tras reinicio es no-store");
        const body = await afterState.json();
        assert.equal(body.routing.roles.plan.model, "custom/plan", "el pin sobrevive a un reinicio del servidor");
        assert.equal(body.routing.roles.plan.effort, "high", "el pin de effort sobrevive al reinicio");
        assert.equal(body.routing.activeRouter?.name, ROUTER.name, "activeRouter sobrevive al reinicio");

        // 4) undo sobre el proceso reiniciado restaura el estado guardado (previo
        // al apply), demostrando que el restore también es propiedad del disco.
        const undo = await fetch(`${second.url}undo`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": second.token },
            body: "{}",
        });
        assert.equal(undo.status, 200, `undo tras reinicio: ${undo.status}`);
        const undone = await undo.json();
        assert.equal(undone.routing.roles.plan.model, "custom/strong", "undo restaura el pin previo al apply");
    } finally {
        if (second) await closeServer(second);
    }

    // Reconcile el primer proceso con el disco tras los writes del segundo.
    const synced = await get("routing");
    assert.equal(synced.json.routing.roles.plan.model, "custom/strong", "la primera instancia ve el undo persistido");
});

test("412 precondition con la revisión real obsoleta sobre /routing y /routers/save (#264)", async () => {
    // Revisiones vivas, tal como las recibe el canvas.
    const rBefore = await get("routing");
    const routersBefore = await get("routers");
    const liveRoutingRev = rBefore.json.revision;
    const liveRoutersRev = routersBefore.json.revision;
    assert.ok(liveRoutingRev && liveRoutersRev, "hay revisiones antes del conflicto");

    // Un segundo escritor avanza routing.json, invalidando liveRoutingRev.
    const secondWriter = await post("routing", { roles: { plan: { model: "custom/flash" } } });
    assert.equal(secondWriter.res.status, 200, `segundo escritor: ${JSON.stringify(secondWriter.json)}`);
    assert.notEqual(secondWriter.json.revision, liveRoutingRev, "la revisión avanzó tras el segundo write");

    // El cliente original reintenta con su revisión (ahora obsoleta) -> 412.
    const stale = await post("routing", { roles: { plan: { model: "custom/plan" } }, baseRevision: liveRoutingRev });
    assert.equal(stale.res.status, 412, `routing obsoleto: ${stale.res.status}`);
    assert.equal(stale.json.conflict, true, "el 412 está marcado como conflicto");
    assert.equal(stale.json.revision, secondWriter.json.revision, "el conflicto devuelve la revisión actual");
    assert.ok(stale.json.routing, "el conflicto devuelve el routing actual para rebase");
    assert.equal(stale.res.headers.get("cache-control"), "no-store", "la respuesta de conflicto es no-store");
    // Issue #273: el cuerpo de conflicto no puede filtrar el token ni rutas
    // absolutas (mismo contrato que scripts/e2e.mjs flow 9 verifica).
    assert.ok(!stale.text.includes(entry.token), "el 412 de /routing no hace eco del token");
    assertNoPathLeak(stale.text, "el cuerpo 412 de /routing", [home]);

    // Un guardado con la revisión fresca SÍ pasa (la guarda es la revisión, no el
    // endpoint): If-Match válido.
    const okRouting = await post("routing", { roles: { plan: { model: "custom/plan" } }, baseRevision: secondWriter.json.revision });
    assert.equal(okRouting.res.status, 200, `routing con revisión fresca: ${okRouting.res.status}`);

    // Mismo contrato en el endpoint de guardado de routers.
    const routersSecond = await post("routers/save", { ...ROUTER, name: "lifecycle-conflict" });
    assert.equal(routersSecond.res.status, 200, `routers segundo escritor: ${JSON.stringify(routersSecond.json)}`);
    assert.notEqual(routersSecond.json.revision, liveRoutersRev, "la revisión de routers avanzó");

    const routersStale = await post("routers/save", { ...ROUTER, name: "lifecycle-conflict-2", baseRevision: liveRoutersRev });
    assert.equal(routersStale.res.status, 412, `routers obsoleto: ${routersStale.res.status}`);
    assert.equal(routersStale.json.conflict, true, "el 412 de routers está marcado como conflicto");
    assert.ok(Array.isArray(routersStale.json.routers), "el conflicto de routers devuelve la lista actual");
    assert.ok(!routersStale.text.includes(entry.token), "el 412 de /routers/save no hace eco del token");
    assertNoPathLeak(routersStale.text, "el cuerpo 412 de /routers/save", [home]);

    const okRouters = await post("routers/save", { ...ROUTER, name: "lifecycle-conflict-2", baseRevision: routersSecond.json.revision });
    assert.equal(okRouters.res.status, 200, `routers con revisión fresca: ${okRouters.res.status}`);

    // Issue #273: las respuestas 412 (y su cuerpo de conflicto) no pueden dejar
    // conexiones SSE ni plazas/timers colgados: entry.clients es el registro
    // autoritativo de streams vivos (#163) y ningún POST lo ocupa.
    assert.equal(entry.clients.size, 0, "el flujo 412 no deja conexiones SSE colgadas");
    assert.equal(entry.heartbeats.size, 0, "el flujo 412 no deja timers de heartbeat");
    const stillResponsive = await get("routing");
    assert.equal(stillResponsive.res.status, 200, "el servidor sigue respondiendo tras los conflictos 412");
});

test("catálogo filtrado por proveedor sin fugas entre proveedores (#264)", async () => {
    const out = await get("catalog");
    assert.equal(out.res.status, 200);
    assert.equal(out.res.headers.get("cache-control"), "no-store", "el catálogo es no-store");
    const providers = out.json.catalog.providers;
    assert.ok(Array.isArray(providers) && providers.length >= 2, `esperaba 2+ proveedores, got ${providers?.length}`);

    // providerOf replica el filtro del renderer (client-core): un id BYOK pertenece
    // al proveedor que precede a su barra.
    const providerOf = (model) => {
        const slash = String(model.id).indexOf("/");
        return slash > 0 ? model.id.slice(0, slash) : "copilot";
    };
    const all = providers.flatMap((p) => p.models);
    for (const provider of providers) {
        const filtered = all.filter((m) => providerOf(m) === provider.id);
        assert.equal(filtered.length, provider.models.length, `filtrar por «${provider.id}» devuelve su partición exacta`);
        assert.ok(filtered.every((m) => providerOf(m) === provider.id), "ningún modelo se filtra desde otro proveedor");
    }

    // En concreto: seleccionar «custom» deja sus modelos y excluye los de «other».
    const customOnly = all.filter((m) => providerOf(m) === "custom");
    assert.ok(customOnly.some((m) => m.id === "custom/plan"), "los modelos custom sobreviven al filtro");
    assert.ok(!customOnly.some((m) => m.id === "other/big"), "el modelo de otro proveedor queda filtrado");

    // Invariante: el payload del catálogo nunca filtra el token de la instancia.
    const text = JSON.stringify(out.json);
    assert.ok(!text.includes(entry.token), "el catálogo no hace eco del token");
});

test("ningún flujo de #264 registró errores internos en el servidor", () => {
    assert.deepEqual(serverErrors, [], "un error registrado (500 silencioso) no debe escapar de estos flujos");
});

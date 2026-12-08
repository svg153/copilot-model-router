// Tests para los routers estilo VS Code (issue #68): definiciones `when`,
// persistencia en extensions/model-router/routers/, revisiones optimistas con
// 412, undo de un paso, applyRouterPatch (mapeo de roles + ids sin resolver) y
// el decisor explícito (routerDecidePrompt / parseRouteDecision).
//
// Aislamiento igual que save-protection.test.mjs: COPILOT_HOME debe fijarse
// antes del import para que routing.mjs resuelva ROUTERS_DIR a un directorio
// desechable.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-routers-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
await writeFile(
    routingFile,
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");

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
                        { id: "custom/quick", label: "Quick", vendor: "custom", tier: "cheap" },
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

const base = () => entry.url;
const postJson = async (path, body) => {
    const res = await fetch(`${base()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
};

const FAST_LANE = {
    version: 1,
    name: "fast-lane",
    displayName: "Fast lane",
    description: "Rutas baratas para tareas mecánicas.",
    switching: "auto",
    routes: [
        { name: "cheap-docs", models: ["custom/flash"], effort: "low", when: "documentaci\u00f3n y ediciones triviales" },
        { name: "planning", models: ["custom/think"], when: "planificar o diseñar", guidance: "tareas de arquitectura" },
    ],
};

async function saveFastLane() {
    return routing.saveRouter(FAST_LANE);
}

// --- normalizeRouterDoc (validaci\u00f3n) ----------------------------------------

test("normalizeRouterDoc rechaza no-objetos y nombres inv\u00e1lidos", () => {
    assert.throws(() => routing.normalizeRouterDoc(null));
    assert.throws(() => routing.normalizeRouterDoc("router"));
    assert.throws(() => routing.normalizeRouterDoc([]));
    assert.throws(() => routing.normalizeRouterDoc({ routes: [{ name: "r", models: ["m"] }] }));
    assert.throws(() => routing.normalizeRouterDoc({ name: "UPPER", routes: [{ name: "r", models: ["m"] }] }));
});

test("normalizeRouterDoc exige version 1, switching v\u00e1lido y rutas no vac\u00edas", () => {
    assert.throws(() => routing.normalizeRouterDoc({ version: 2, name: "a", routes: [{ name: "r", models: ["m"] }] }));
    assert.throws(() => routing.normalizeRouterDoc({ name: "a", switching: "other", routes: [{ name: "r", models: ["m"] }] }));
    assert.throws(() => routing.normalizeRouterDoc({ name: "a", routes: [] }));
});

test("normalizeRouterDoc rechaza rutas duplicadas, sin modelos y effort inv\u00e1lido", () => {
    assert.throws(() => routing.normalizeRouterDoc({
        name: "a", routes: [{ name: "r", models: ["m"] }, { name: "r", models: ["m"] }],
    }));
    assert.throws(() => routing.normalizeRouterDoc({ name: "a", routes: [{ name: "r" }] }));
    assert.throws(() => routing.normalizeRouterDoc({ name: "a", routes: [{ name: "r", models: [""] }] }));
    assert.throws(() => routing.normalizeRouterDoc({ name: "a", routes: [{ name: "r", models: ["m"], effort: "insane" }] }));
});

test("normalizeRouterDoc conserva displayName/description y fija enforcement por defecto", () => {
    const out = routing.normalizeRouterDoc({
        version: 1,
        name: "a",
        displayName: "  T\u00edtulo  ",
        description: "  Desc  ",
        switching: "auto",
        routes: [{ name: "r", models: ["m"], enforcement: "required" }],
    });
    assert.equal(out.displayName, "T\u00edtulo");
    assert.equal(out.description, "Desc");
    assert.equal(out.switching, "auto");
    assert.equal(out.routes[0].enforcement, "required");
    assert.equal(routing.normalizeRouterDoc({ name: "a", routes: [{ name: "r", models: ["m"] }] }).routes[0].enforcement, "preferred");
});

test("normalizeRouterDoc en modo estricto rechaza modelos pelados que no resuelven", () => {
    const doc = { name: "a", routes: [{ name: "r", models: ["desconocido"] }] };
    assert.throws(() => routing.normalizeRouterDoc(doc, ["custom/flash"], { strictModels: true }));
    // En modo tolerante (carga desde disco) el id se conserva tal cual.
    const loose = routing.normalizeRouterDoc(doc, ["custom/flash"], { strictModels: false });
    assert.equal(loose.routes[0].models[0], "desconocido");
});

// --- resolveOrNull -----------------------------------------------------------

test("resolveOrNull: cat\u00e1logo vac\u00edo deja el id pasar", () => {
    assert.equal(routing.resolveOrNull("cualquiera/x", []), "cualquiera/x");
});

test("resolveOrNull: coincidencia exacta y prefijo de proveedor", () => {
    assert.equal(routing.resolveOrNull("custom/flash", ["custom/flash"]), "custom/flash");
    assert.equal(routing.resolveOrNull("/custom/flash", ["custom/flash"]), "/custom/flash");
});

test("resolveOrNull: id pelado solo se cura con basename \u00fanico", () => {
    assert.equal(routing.resolveOrNull("flash", [{ id: "custom/flash" }, { id: "other/flash" }]), null);
    assert.equal(routing.resolveOrNull("flash", [{ id: "custom/flash" }]), "custom/flash");
    assert.equal(routing.resolveOrNull("flash", [{ id: "custom/flash" }, { id: "other/zeta" }]), "custom/flash");
});

// --- persistencia: save / load / revision / delete / undo ---------------------

test("saveRouter persiste el router y routersRevision pasa de absent a hash", async () => {
    assert.equal(await routing.routersRevision(), "absent");
    const saved = await saveFastLane();
    assert.equal(saved.router.name, "fast-lane");
    assert.match(saved.revision, /^[0-9a-f]{16}$/);
    const onDisk = JSON.parse(await readFile(join(routersDir, "fast-lane.json"), "utf8"));
    assert.equal(onDisk.displayName, "Fast lane");
    assert.equal(onDisk.routes.length, 2);

    const loaded = await routing.loadRouters();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].name, "fast-lane");
});

test("saveRouter con baseRevision obsoleta devuelve 412 y no escribe", async () => {
    const before = await readFile(join(routersDir, "fast-lane.json"), "utf8");
    const err = await routing.saveRouter(
        { ...FAST_LANE, description: "otro" },
        { baseRevision: "deadbeefdeadbeef" }
    ).catch((e) => e);
    assert.equal(err.status, 412);
    assert.ok(Array.isArray(err.routers));
    assert.match(err.revision, /^[0-9a-f]{16}$/);
    const onDisk = await readFile(join(routersDir, "fast-lane.json"), "utf8");
    assert.equal(onDisk, before);
});

test("saveRouter con la revisi\u00f3n actual avanza y guarda snapshot para undo", async () => {
    const current = await routing.routersRevision();
    const next = await routing.saveRouter({ ...FAST_LANE, description: "v2" }, { baseRevision: current });
    assert.notEqual(next.revision, current);
    // Issue #166: el snapshot ya no es el fichero plano del backup, sino el nivel mas
    // nuevo de la pila (routers.bak/undo-<id>).
    const top = (await routing.routersUndoStack())[0];
    assert.equal(top.kind, "save");
    assert.equal(top.revision, current);
    assert.equal(next.undos, 1);
    const bak = JSON.parse(await readFile(join(routersBakDir, `undo-${top.id}`, "fast-lane.json"), "utf8"));
    assert.equal(bak.description, "Rutas baratas para tareas mec\u00e1nicas.");
});

test("deleteRouter borra el fichero y undo del borrado lo restaura", async () => {
    const removed = await routing.deleteRouter("fast-lane");
    // After delete with no remaining routers, revision is "absent"
    assert.ok(removed.revision === "absent" || /^[0-9a-f]{16}$/.test(removed.revision));
    assert.equal((await routing.loadRouters()).length, 0);
    const undone = await routing.undoRouters();
    assert.equal(undone.routers.length, 1);
    assert.equal(undone.routers[0].name, "fast-lane");
});

test("deleteRouter sobre un router inexistente falla en espa\u00f1ol", async () => {
    const err = await routing.deleteRouter("fantasma").catch((e) => e);
    assert.match(err.message, /No existe el router/);
});

test("undoRouters sin snapshot previo falla", async () => {
    await rm(routersBakDir, { recursive: true, force: true });
    await assert.rejects(() => routing.undoRouters(), /deshacer/);
});

test("undoRouters repetido restaura cada snapshot de la pila, no una reversión cambio a cambio", async () => {
    // Estado inicial determinista: solo fast-lane, descripción conocida.
    await routing.saveRouter({ ...FAST_LANE, description: "base" });
    await routing.saveRouter({ ...FAST_LANE, description: "primera" });
    const beforeUndo = JSON.parse(await readFile(join(routersDir, "fast-lane.json"), "utf8"));
    assert.equal(beforeUndo.description, "primera");

    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((router) => router.name), ["fast-lane"]);
    const onDisk = JSON.parse(await readFile(join(routersDir, "fast-lane.json"), "utf8"));
    // El undo devuelve la foto entera del nivel mas nuevo: el estado guardado justo
    // antes de la última mutación ("base"), no una reversión cambio a cambio.
    assert.equal(onDisk.description, "base");
    // Queda un deshacer pendiente: el snapshot anterior a esa mutación.
    assert.equal(undone.undos, 1);

    // Issue #166: un segundo undo retrocede un paso mas en el historial.
    const again = await routing.undoRouters();
    assert.equal(again.routers.length, 1);
    assert.equal(again.undos, 0);
    const back = JSON.parse(await readFile(join(routersDir, "fast-lane.json"), "utf8"));
    assert.equal(back.description, "v2");
});

test("undoRouters tras delete→undo→undo: cada undo deshace un paso y el último informa (#118, #166)", async () => {
    // Estado determinista: dos routers presentes, sin backup residual.
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    await routing.saveRouter({ ...FAST_LANE, name: "alfa" });
    await routing.saveRouter({ ...FAST_LANE, name: "beta" });

    await routing.deleteRouter("alfa");
    assert.deepEqual((await routing.loadRouters()).map((r) => r.name), ["beta"]);

    // Primer undo: restaura el fichero borrado (hay un cambio real).
    const undone = await routing.undoRouters();
    assert.deepEqual(undone.routers.map((r) => r.name).sort(), ["alfa", "beta"]);
    // Queda el snapshot anterior a la creación de beta.
    assert.equal(undone.undos, 1);

    // Segundo undo (#166): retrocede un paso mas, al estado previo a la creación de
    // beta. Antes esto era imposible: el undo único se conformaba con un intercambio
    // no-op o, peor, devolvía un 200 vacío (#118).
    const again = await routing.undoRouters();
    assert.deepEqual(again.routers.map((r) => r.name), ["alfa"]);
    assert.equal(again.undos, 0);

    // Pila agotada: se informa como ClientError (→ 400), nunca un éxito vacío.
    const err = await routing.undoRouters().catch((e) => e);
    assert.ok(err instanceof routing.ClientError);
    assert.match(err.message, /No hay una versión anterior/);

    // Deja el directorio limpio para los tests HTTP que siguen (comparten estado).
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
});

// --- applyRouterPatch ---------------------------------------------------------

const CATALOG = [{ models: [{ id: "custom/flash" }, { id: "custom/think" }, { id: "custom/quick" }] }];

test("applyRouterPatch mapea rutas a roles por nombre/when/guidance", () => {
    const { patch, matched, unresolved } = routing.applyRouterPatch(
        {
            name: "lane",
            switching: "auto",
            routes: [
                { name: "planning", models: ["custom/think"], effort: "high" },
                { name: "cheap-docs", models: ["custom/flash"], when: "editar documentaci\u00f3n" },
            ],
        },
        CATALOG
    );
    assert.equal(patch.roles.plan.model, "custom/think");
    assert.equal(patch.roles.plan.effort, "high");
    assert.equal(patch.roles.execute.model, "custom/flash");
    assert.equal(matched.plan, "planning");
    assert.equal(unresolved.length, 0);
    assert.equal(patch.activeRouter.name, "lane");
});

test("applyRouterPatch reporta ids sin resolver y no fija roles", () => {
    const { patch, unresolved } = routing.applyRouterPatch(
        { name: "lane", switching: "manual", routes: [{ name: "verify-checks", models: ["fantasma"] }] },
        CATALOG
    );
    assert.ok(unresolved.includes("fantasma"));
    assert.equal(patch.roles.verify, undefined);
});

// --- decisor expl\u00edcito ---------------------------------------------------------

test("routerDecidePrompt pide JSON estricto con las rutas", () => {
    const prompt = routing.routerDecidePrompt(FAST_LANE, "revisar el PR", "verify");
    assert.match(prompt, /"route"/);
    assert.match(prompt, /"reason"/);
    assert.match(prompt, /cheap-docs/);
    assert.match(prompt, /when: documentaci\u00f3n y ediciones triviales/);
});

test("parseRouteDecision acepta JSON exacto y embebido", () => {
    const decision = routing.parseRouteDecision('{"route": "planning", "reason": "tarea de dise\u00f1o"}', FAST_LANE);
    assert.equal(decision.route, "planning");
    assert.equal(decision.model, "custom/think");
    const embedded = routing.parseRouteDecision(
        `An\u00e1lisis:\n{"route": "cheap-docs", "reason": "edici\u00f3n trivial"}\nfin`,
        FAST_LANE
    );
    assert.equal(embedded.route, "cheap-docs");
    assert.equal(embedded.effort, "low");
});

test("parseRouteDecision devuelve null ante basura o rutas desconocidas", () => {
    assert.equal(routing.parseRouteDecision("sin json", FAST_LANE), null);
    assert.equal(routing.parseRouteDecision('{"route": "no-existe"}', FAST_LANE), null);
    assert.equal(routing.parseRouteDecision("{}", { routes: [] }), null);
});

// --- policyProse con router activo ----------------------------------------------

test("policyProse incluye el bloque del router activo y la limitaci\u00f3n", () => {
    const prose = routing.policyProse({ ...routing.DEFAULT_ROUTING, activeRouter: FAST_LANE });
    assert.match(prose, /Active router: "Fast lane"/);
    assert.match(prose, /- planning: models custom\/think/);
    assert.match(prose, /planning when: planificar o dise\u00f1ar/);
    assert.match(prose, /router-decide/);
    assert.match(prose, /delegation boundaries/);
});

test("policyProse sin router activo no incluye el bloque", () => {
    assert.doesNotMatch(routing.policyProse(routing.DEFAULT_ROUTING), /Active router/);
});

// --- mergeRouting con activeRouter ----------------------------------------------

test("POST /routing propaga y reemplaza activeRouter (mergeRouting via HTTP)", async () => {
    // First set a router via /routers/apply so activeRouter is in routing.json
    await postJson("routers/save", FAST_LANE);
    const applied = await postJson("routers/apply", { name: "fast-lane" });
    assert.equal(applied.status, 200);
    // Now verify activeRouter is in routing.json
    const getRouting = await fetch(`${base()}routing`);
    const routingBody = await getRouting.json();
    assert.equal(routingBody.routing.activeRouter?.name, "fast-lane");
    // Clean up
    await postJson("routers/delete", { name: "fast-lane" });
});

// --- endpoints HTTP -----------------------------------------------------------

test("GET /routers expone routers y revisi\u00f3n", async () => {
    await saveFastLane();
    const res = await fetch(`${base()}routers`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.routers.length, 1);
    assert.match(String(body.revision), /^[0-9a-f]{16}$/);
    // Issue #166: la respuesta expose cuantos deshaceres hay pendientes.
    assert.ok(Number.isInteger(body.undos));
});

test("POST /routers/save valida y guarda v\u00eda HTTP", async () => {
    const saved = await postJson("routers/save", FAST_LANE);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.router.name, "fast-lane");
    const invalid = await postJson("routers/save", { name: "NOPE", routes: [] });
    assert.equal(invalid.status, 400);
    assert.ok(invalid.body.error);
});

test("POST /routers/save obsoleto devuelve 412 con el estado actual", async () => {
    const res = await postJson("routers/save", { ...FAST_LANE, baseRevision: "deadbeefdeadbeef" });
    assert.equal(res.status, 412);
    assert.equal(res.body.conflict, true);
    assert.ok(Array.isArray(res.body.routers));
    assert.match(String(res.body.revision), /^[0-9a-f]{16}$/);
});

test("POST /routers/apply fija pines por rol y snapshot activeRouter", async () => {
    const applied = await postJson("routers/apply", { name: "fast-lane" });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.routing.roles.plan.model, "custom/think");
    assert.equal(applied.body.routing.activeRouter.name, "fast-lane");
    assert.ok(applied.body.matched.plan);
    await postJson("routers/delete", { name: "fast-lane" });
});

test("POST /routers/apply sin routers devuelve 400", async () => {
    await postJson("routers/delete", { name: "fast-lane" });
    await postJson("routers/delete", { name: "broken-lane" });
    const res = await postJson("routers/apply", {});
    assert.equal(res.status, 400);
    // Issue #688: neutral wire text + stable code; the canvas localizes it.
    assert.equal(res.body.code, "no-routers-to-apply");
    assert.match(res.body.error, /There are no routers to apply/);
});

test("POST /routers/delete y /routers/undo v\u00eda HTTP", async () => {
    await saveFastLane();
    const removed = await postJson("routers/delete", { name: "fast-lane" });
    assert.equal(removed.status, 200);
    // After delete with no remaining routers, revision is "absent"
    assert.ok(removed.body.revision === "absent" || /^[0-9a-f]{16}$/.test(String(removed.body.revision)));
    const undone = await postJson("routers/undo", {});
    assert.equal(undone.status, 200);
    assert.equal(undone.body.routers[0].name, "fast-lane");
});

test("rutas /routers desconocidas devuelven 404", async () => {
    const res = await postJson("routers/nope", {});
    assert.equal(res.status, 404);
});

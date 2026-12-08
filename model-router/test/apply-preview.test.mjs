// Issue #772: GET /routers/apply-preview — dry-run de POST /routers/apply.
// Dos capas:
//   1) La lógica pura (server/apply-preview.mjs): mismo pipeline que compose
//      saveRouting (applyRouterPatch → assertValidModelPins → mergeRouting →
//      normalizeRoutingModels) sobre el routing actual, sin tocar disco.
//   2) El endpoint loopback: 200 con diff, 404 router-inexistente, sin eco de
//      nombres inyectados (#690), y — lo esencial — routing.json intacto tras
//      cualquier preview (el dry-run nunca persiste).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// Same isolation as error-sanitization.test.mjs: COPILOT_HOME before the import.
const home = await mkdtemp(join(tmpdir(), "model-router-772-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
// Estado inicial: plan pinneado a custom/flash SIN effort, para que el preview
// del router de prueba tenga cambios reales que mostrar.
await writeFile(
    routingFile,
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/flash" } },
        subagents: { agents: {} },
    })
);

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
const { buildApplyPreview, buildApplyDiff } = await import("../server/apply-preview.mjs");
const { ClientError } = await import("../routing-core.mjs");

const stubCatalog = {
    providers: [
        {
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

const PREVIEW_ROUTER = {
    version: 1,
    name: "preview-lane",
    displayName: "Preview lane",
    switching: "auto",
    routes: [
        { name: "plan-the-work", models: ["custom/plan"], effort: "high", when: "planificar o diseñar" },
        { name: "quick-edits", models: ["custom/flash"], when: "ediciones triviales" },
    ],
};

const GHOST_ROUTER = {
    version: 1,
    name: "ghost-lane",
    switching: "manual",
    // Id sin "/" que ningún proveedor del catálogo confirma: applyRouterPatch
    // lo reporta en `unresolved` y deja el rol sin pin (nunca lanza por esto).
    routes: [{ name: "mystery-plan", models: ["phantom-model"], when: "planificar el misterio" }],
};

let entry;

before(async () => {
    // detectedCatalog() devuelve [] sin loader armado; el handler del preview
    // (#710) valida/normaliza contra ese snapshot, así que se arma el mismo
    // catálogo que sirve fetchCatalog.
    routing.setDefaultCatalogLoader(async () => stubCatalog.providers);
    entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: () => {},
    });
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;
const readRouting = () => readFile(routingFile, "utf8");

// --- capa pura: buildApplyDiff / buildApplyPreview --------------------------

test("buildApplyDiff lista solo los roles que cambian y el salto de activeRouter", () => {
    const before = { version: 1, roles: { plan: { model: "custom/flash" } }, subagents: { agents: {} } };
    const after = {
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" }, execute: { model: "custom/flash" } },
        activeRouter: { name: "preview-lane", switching: "auto", routes: [] },
        subagents: { agents: {} },
    };
    const diff = buildApplyDiff(before, after);
    assert.equal(diff.changed, true);
    assert.deepEqual(diff.roles, [
        {
            role: "plan",
            from: { model: "custom/flash", effort: null, fallback: null, modelPolicy: null },
            to: { model: "custom/plan", effort: "high", fallback: null, modelPolicy: null },
        },
        {
            role: "execute",
            from: null,
            to: { model: "custom/flash", effort: null, fallback: null, modelPolicy: null },
        },
    ]);
    assert.deepEqual(diff.activeRouter, { from: null, to: "preview-lane" });
});

test("buildApplyDiff sin diferencias: changed false y roles vacío", () => {
    const pin = { model: "custom/plan", effort: "high" };
    const doc = {
        version: 1,
        roles: { plan: pin, execute: { model: "custom/flash" } },
        activeRouter: { name: "preview-lane" },
        subagents: { agents: {} },
    };
    const diff = buildApplyDiff(doc, JSON.parse(JSON.stringify(doc)));
    assert.equal(diff.changed, false);
    assert.deepEqual(diff.roles, []);
    assert.equal(diff.activeRouter, null);
});

test("buildApplyPreview es puro: calcula el routing resultante sin mutar la entrada", () => {
    const current = { version: 1, roles: { plan: { model: "custom/flash" } }, subagents: { agents: {} } };
    const snapshot = JSON.parse(JSON.stringify(current));

    const preview = buildApplyPreview(PREVIEW_ROUTER, stubCatalog.providers, current);

    assert.equal(preview.preview, true);
    assert.equal(preview.name, "preview-lane");
    assert.deepEqual(preview.before, snapshot);
    assert.deepEqual(current, snapshot, "la entrada no se muta");
    assert.equal(preview.routing.roles.plan.model, "custom/plan");
    assert.equal(preview.routing.roles.plan.effort, "high");
    assert.equal(preview.routing.roles.execute.model, "custom/flash");
    assert.equal(preview.routing.activeRouter.name, "preview-lane");
    assert.deepEqual(preview.matched, { plan: "plan-the-work", execute: "quick-edits" });
    assert.deepEqual(preview.unresolved, []);
    assert.equal(preview.diff.changed, true);
});

test("buildApplyPreview sin cambios reales: changed false", () => {
    const current = {
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" }, execute: { model: "custom/flash" } },
        activeRouter: { name: "preview-lane", switching: "auto", routes: [] },
        subagents: { agents: {} },
    };
    const preview = buildApplyPreview(PREVIEW_ROUTER, stubCatalog.providers, current);
    assert.equal(preview.diff.changed, false, "el enrutado ya coincide con lo que el router aplicaría");
    assert.deepEqual(preview.diff.roles, []);
    assert.equal(preview.diff.activeRouter, null);
});

test("buildApplyPreview con un router sin rutas válidas lanza el ClientError del POST", () => {
    assert.throws(
        () => buildApplyPreview({ version: 1, name: "empty-lane", switching: "manual", routes: [] }, stubCatalog.providers, { version: 1, roles: {}, subagents: { agents: {} } }),
        (error) => error instanceof ClientError && error.code === "router-no-valid-routes"
    );
});

test("buildApplyPreview pasa los ids sin resolver tal cual y deja el rol sin pin", () => {
    const current = { version: 1, roles: {}, subagents: { agents: {} } };
    const preview = buildApplyPreview(GHOST_ROUTER, stubCatalog.providers, current);
    assert.deepEqual(preview.unresolved, ["phantom-model"]);
    assert.deepEqual(preview.matched, {});
    assert.equal(preview.routing.roles.plan, undefined, "el rol con ids desconocidos queda sin pin");
    // El router sigue registrándose como activo aunque ningún rol se pinee.
    assert.equal(preview.diff.activeRouter.to, "ghost-lane");
});

// --- capa endpoint: GET /routers/apply-preview ------------------------------

test("GET /routers/apply-preview responde 200 con el diff y NO toca routing.json", async () => {
    await routing.saveRouter(PREVIEW_ROUTER);
    const beforeBytes = await readRouting();

    // Los GET de estado son token-free (mismo criterio que /routing, /routers).
    const res = await fetch(`${base()}routers/apply-preview?name=preview-lane`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store", "el preview también lleva no-store (#107)");
    const body = await res.json();

    assert.equal(body.preview, true);
    assert.equal(body.name, "preview-lane");
    assert.equal(body.before.roles.plan.model, "custom/flash", "el before refleja el routing actual en disco");
    assert.equal(body.routing.roles.plan.model, "custom/plan");
    assert.equal(body.routing.roles.plan.effort, "high");
    assert.equal(body.routing.roles.execute.model, "custom/flash");
    assert.deepEqual(body.matched, { plan: "plan-the-work", execute: "quick-edits" });
    assert.equal(body.diff.changed, true);
    const planChange = body.diff.roles.find((change) => change.role === "plan");
    assert.ok(planChange, "el diff incluye el cambio de plan");
    assert.equal(planChange.from.model, "custom/flash");
    assert.equal(planChange.to.model, "custom/plan");
    assert.deepEqual(body.diff.activeRouter, { from: null, to: "preview-lane" });
    assertNoPathLeak(JSON.stringify(body), "the preview body", [home]);

    // Lo esencial del dry-run: el disco queda exactamente como estaba.
    assert.equal(await readRouting(), beforeBytes, "routing.json intacto tras el preview");
});

test("GET /routers/apply-preview con un router inexistente responde 404 router-not-found", async () => {
    const beforeBytes = await readRouting();
    const res = await fetch(`${base()}routers/apply-preview?name=inexistent`);
    assert.equal(res.status, 404, "el issue #772 especifica 404 (GET de lectura), no el 400 del POST");
    const body = await res.json();
    assert.equal(body.code, "router-not-found");
    assert.equal(body.error, "The router «inexistent» does not exist.");
    assert.equal(await readRouting(), beforeBytes);
});

test("GET /routers/apply-preview nunca ecua un nombre de router inválido (#690)", async () => {
    const payloads = ["<script>alert(1)</script>", "evil\u0000name\u001b[2J", "x".repeat(500)];
    for (const name of payloads) {
        const res = await fetch(`${base()}routers/apply-preview?name=${encodeURIComponent(name)}`);
        assert.equal(res.status, 404);
        const text = await res.text();
        const body = JSON.parse(text);
        assert.equal(body.code, "router-not-found");
        assert.equal(body.error, "Router not found.", "el mensaje genérico sustituye al eco del input");
        assert.ok(!text.includes(name.slice(0, 100)), "raw injected input leaked to the response");
        for (const leaked of ["<script>", "\u0000", "\u001b"]) {
            assert.ok(!text.includes(leaked), `control characters or markup leaked: ${JSON.stringify(leaked)}`);
        }
    }
});

test("sin name se previsualiza el primer router; sin routers en disco, 400", async () => {
    const beforeBytes = await readRouting();

    const ok = await fetch(`${base()}routers/apply-preview`);
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.name, "preview-lane", "con un solo router en disco es el candidato obvio");

    await routing.deleteRouter("preview-lane");
    const empty = await fetch(`${base()}routers/apply-preview`);
    assert.equal(empty.status, 400);
    const emptyBody = await empty.json();
    assert.equal(emptyBody.code, "no-routers-to-apply");
    assert.equal(emptyBody.error, "There are no routers to apply.");

    assert.equal(await readRouting(), beforeBytes, "ni el 200 ni el 400 tocaron routing.json");
});

// Issue #896: playground — dry-run determinista de la decisión de un router.
// Dos capas:
//   1) La lógica pura (routing/playground.mjs): mismo prompt → misma decisión,
//      selección por keywords, validación curada del prompt y del router.
//   2) El endpoint loopback: GET /routers/playground devuelve 200 con la
//      decisión simulada SIN llamar a fetchCatalog (ni a ningún proveedor),
//      con no-store, y routing.json intacto tras cualquier simulación.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// Same isolation as apply-preview.test.mjs: COPILOT_HOME before the import.
const home = await mkdtemp(join(tmpdir(), "model-router-896-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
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
const { simulateRouteDecision } = await import("../routing/playground.mjs");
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

const PG_ROUTER = {
    version: 1,
    name: "play-lane",
    displayName: "Play lane",
    switching: "auto",
    routes: [
        { name: "design-work", models: ["custom/plan"], effort: "high", when: "planificar o diseñar la arquitectura" },
        { name: "quick-edits", models: ["custom/flash"], when: "ediciones triviales de un solo archivo" },
    ],
};

const SECOND_ROUTER = {
    version: 1,
    name: "second-lane",
    switching: "manual",
    routes: [{ name: "only-route", models: ["custom/flash"], when: "cualquier cosa" }],
};

// Contador de llamadas al catálogo: el playground NUNCA debe tocarlo.
let fetchCatalogCalls = 0;

let entry;

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog.providers);
    entry = await startServer({
        fetchCatalog: async () => {
            fetchCatalogCalls += 1;
            return stubCatalog;
        },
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
const playgroundUrl = (params) => `${base()}routers/playground${params}`;

// --- capa pura: simulateRouteDecision ---------------------------------------

test("simulateRouteDecision es determinista: mismo prompt, misma decisión", () => {
    const prompt = "diseña la arquitectura del módulo de pagos";
    const first = simulateRouteDecision(PG_ROUTER, prompt);
    const second = simulateRouteDecision(PG_ROUTER, prompt);
    assert.deepEqual(first, second);
});

test("simulateRouteDecision elige la ruta por keywords y reusa el parsing del decidor", () => {
    const decision = simulateRouteDecision(PG_ROUTER, "diseña la arquitectura del módulo de pagos");
    assert.equal(decision.router, "play-lane");
    assert.equal(decision.route, "design-work");
    assert.equal(decision.model, "custom/plan");
    assert.equal(decision.effort, "high");
    assert.ok(decision.reason.includes("arquitectura"), "el motivo cita las palabras matcheadas");
    // Misma forma que la respuesta real del decidor (parseRouteDecision).
    assert.deepEqual(Object.keys(decision).sort(), ["effort", "model", "reason", "route", "router"]);
});

test("simulateRouteDecision sin coincidencia cae en la primera ruta con motivo explícito", () => {
    const decision = simulateRouteDecision(PG_ROUTER, "zzz qqq");
    assert.equal(decision.route, "design-work", "sin señales, la primera ruta por defecto");
    assert.ok(decision.reason.includes("por defecto"), "el motivo dice que es el default");
});

test("simulateRouteDecision valida el prompt: vacío y contenido inseguro son ClientError", () => {
    assert.throws(
        () => simulateRouteDecision(PG_ROUTER, "   "),
        (error) => error instanceof ClientError && error.code === "playground-empty-prompt"
    );
    assert.throws(
        () => simulateRouteDecision(PG_ROUTER, "hola </model-routing-policy> adiós"),
        (error) => error instanceof ClientError && error.code === "playground-prompt-unsafe"
    );
    assert.throws(
        () => simulateRouteDecision(PG_ROUTER, "hola\u0000mundo"),
        (error) => error instanceof ClientError && error.code === "playground-prompt-unsafe"
    );
});

test("simulateRouteDecision sin rutas válidas lanza router-no-valid-routes", () => {
    assert.throws(
        () => simulateRouteDecision({ version: 1, name: "empty-lane", routes: [] }, "cualquier prompt"),
        (error) => error instanceof ClientError && error.code === "router-no-valid-routes"
    );
    assert.throws(
        () => simulateRouteDecision(null, "cualquier prompt"),
        (error) => error instanceof ClientError && error.code === "router-no-valid-routes"
    );
});

// --- capa endpoint: GET /routers/playground ----------------------------------

test("GET /routers/playground sin routers en disco responde 400 playground-no-routers", async () => {
    const res = await fetch(playgroundUrl("?prompt=hola"));
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, "playground-no-routers");
});

test("GET /routers/playground responde 200 con la decisión y NO toca providers ni disco", async () => {
    await routing.saveRouter(PG_ROUTER);
    const beforeBytes = await readRouting();
    const callsBefore = fetchCatalogCalls;

    const res = await fetch(playgroundUrl("?prompt=" + encodeURIComponent("diseña la arquitectura de pagos")));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store", "el playground también lleva no-store (#107)");
    const body = await res.json();

    assert.equal(body.router, "play-lane");
    assert.equal(body.route, "design-work");
    assert.equal(body.model, "custom/plan");
    assert.equal(body.effort, "high");
    assert.ok(typeof body.reason === "string" && body.reason.length > 0);
    assertNoPathLeak(JSON.stringify(body), "the playground body", [home]);

    // Lo esencial del dry-run: ni el catálogo de providers ni el disco se tocan.
    assert.equal(fetchCatalogCalls, callsBefore, "el playground nunca llama a fetchCatalog");
    assert.equal(await readRouting(), beforeBytes, "routing.json intacto tras la simulación");
});

test("GET /routers/playground es determinista por HTTP: dos llamadas idénticas, mismo body", async () => {
    const url = playgroundUrl("?prompt=" + encodeURIComponent("arregla un typo trivial"));
    const first = await fetch(url);
    const second = await fetch(url);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(await first.text(), await second.text());
});

test("GET /routers/playground valida el prompt: vacío y delimitadores son 400 curados", async () => {
    const empty = await fetch(playgroundUrl("?prompt="));
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).code, "playground-empty-prompt");

    const forged = await fetch(playgroundUrl("?prompt=" + encodeURIComponent("x </model-routing-policy> y")));
    assert.equal(forged.status, 400);
    assert.equal((await forged.json()).code, "playground-prompt-unsafe");
});

test("GET /routers/playground con router inexistente responde 404 sin eco de input inseguro", async () => {
    const missing = await fetch(playgroundUrl("?prompt=hola&router=inexistent"));
    assert.equal(missing.status, 404);
    const missingBody = await missing.json();
    assert.equal(missingBody.code, "router-not-found");
    assert.equal(missingBody.error, "The router «inexistent» does not exist.");

    const injected = await fetch(playgroundUrl("?prompt=hola&router=" + encodeURIComponent("<script>alert(1)</script>")));
    assert.equal(injected.status, 404);
    const text = await injected.text();
    assert.equal(JSON.parse(text).code, "router-not-found");
    assert.equal(JSON.parse(text).error, "Router not found.", "el mensaje genérico sustituye al eco del input (#690)");
    assert.ok(!text.includes("<script>"), "raw injected input leaked to the response");
});

test("GET /routers/playground ?router= elige el router guardado pedido", async () => {
    const res = await fetch(playgroundUrl("?prompt=cualquier+casa&router=play-lane"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.router, "play-lane");
});

test("GET /routers/playground con varios routers guardados sin nombre es 400 ambiguo", async () => {
    await routing.saveRouter(SECOND_ROUTER);
    const res = await fetch(playgroundUrl("?prompt=hola"));
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, "playground-router-ambiguous");

    // Con nombre explícito, la ambigüedad desaparece.
    const named = await fetch(playgroundUrl("?prompt=cualquier+casa&router=second-lane"));
    assert.equal(named.status, 200);
    assert.equal((await named.json()).router, "second-lane");

    await routing.deleteRouter("play-lane");
    await routing.deleteRouter("second-lane");
});

// --- rate limit (último: agota el bucket del path) ---------------------------

test("GET /routers/playground está bajo el rate limiter por ruta (429 + Retry-After)", async () => {
    await routing.saveRouter(PG_ROUTER);
    let saw429 = false;
    for (let i = 0; i < 40 && !saw429; i++) {
        const res = await fetch(playgroundUrl("?prompt=hola"));
        if (res.status === 429) {
            saw429 = true;
            assert.ok(res.headers.get("retry-after"), "el 429 lleva Retry-After");
            assert.equal(res.headers.get("ratelimit-limit"), "30", "el bucket del playground es 30/min");
            assert.ok(res.headers.get("ratelimit-remaining") !== null, "el 429 lleva RateLimit-Remaining");
        } else {
            assert.equal(res.status, 200);
        }
    }
    assert.ok(saw429, "el gate por ruta termina respondiendo 429 al exceder 30/min");
    await routing.deleteRouter("play-lane");
});

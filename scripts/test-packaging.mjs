#!/usr/bin/env node
// Issue #293: server lifecycle integration test (save / apply / undo / pin / 412 / catalog).
//
// This is a focused lifecycle harness for the packaging CI step. Unlike
// scripts/e2e.mjs (the broad 10-flow suite) it boots the real loopback server
// from the repository (not from an installed distribution) against a throwaway
// COPILOT_HOME, drives the six flows named in the issue over HTTP, and tears
// everything down so no user state is touched and no socket is left open:
//
//   1. POST /routers/save with the token -> 200; the router lists in GET /routers
//      and lands on disk inside the isolated home.
//   2. POST /routers/apply -> 200; GET /routing reflects the applied pins.
//   3. POST /undo -> 200; the pre-apply state is restored.
//   4. POST /routing (pin a model) -> 200 with a new revision; the pin is on disk.
//   5. Verify 412 on unpin: a POST /reset carrying the STALE revision is refused
//      with a 412 ClientError (the pin is NOT clobbered); the same unpin with the
//      FRESH revision passes with 200.
//   6. GET /catalog -> 200 no-store, catalog + diagnostics; the token never leaks.
//
// Acceptance: prints "packaging: ok N/N" and exits non-zero on failure. The
// server is always killed (closeServer) and the temp home removed (best-effort,
// Windows EBUSY-safe) so the run cannot leak side effects into the user's real
// COPILOT_HOME. No secret is ever logged: the per-instance token is printed
// masked only.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const { closeServer, removeTempDir, assertNoPathLeak } = await import(
    pathToFileURL(join(repoRoot, "model-router", "test", "suite-helpers.mjs")).href
);

// ---- 1. Isolated home + stub catalog ---------------------------------------
//
// COPILOT_HOME must be set BEFORE routing.mjs resolves ARTIFACT_DIR, so this
// process writes every artifact inside `home` and never into the real user tree.
const home = await mkdtemp(join(tmpdir(), "model-router-packaging-"));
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

const { startServer } = await import(pathToFileURL(join(repoRoot, "model-router", "server.mjs")).href);
const routing = await import(pathToFileURL(join(repoRoot, "model-router", "routing.mjs")).href);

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
// Router saves/loads validate model ids against the detected catalog (the same
// hook extension.mjs wires at boot), so the stub must reach routing-core too.
routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);

const appliedPins = [];
const failures = [];
let entry;

try {
    entry = await startServer({
        fetchCatalog: async () => STUB_CATALOG,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async (doc) => {
            appliedPins.push(doc);
            return true;
        },
        // Anything that reaches the log channel is a silent 500 waiting to happen;
        // collecting (and asserting empty) keeps such a slip from going green.
        logError: (error) => {
            failures.push(`unexpected server error logged: ${error?.stack ?? error}`);
        },
    });
} catch (error) {
    console.error(`FAIL boot: ${error?.stack ?? error}`);
    await removeTempDir(home);
    process.exit(1);
}

const base = entry.url;
const token = entry.token;

// ---- helpers ---------------------------------------------------------------

async function get(path) {
    const res = await fetch(`${base}${path}`);
    const text = await res.text();
    return { res, text, json: text.startsWith("{") ? JSON.parse(text) : null };
}

async function post(path, body) {
    const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": token },
        body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    return { res, text, json: text ? JSON.parse(text) : null };
}

function mask(secret) {
    return `${secret.slice(0, 4)}…${secret.slice(-2)}`;
}

function assertNoLeak(text, label) {
    assert.ok(!text.includes(token), `${label}: leaked the instance token`);
    assertNoPathLeak(text, label, [home, repoRoot]);
}

function check(name, fn) {
    return (async () => {
        try {
            await fn();
            return true;
        } catch (error) {
            failures.push(`${name}: ${error?.message ?? error}`);
            console.error(`FAIL ${name}\n${error?.stack ?? error}`);
            return false;
        }
    })();
}

let passed = 0;
function report(name, ok) {
    if (ok) {
        passed += 1;
        console.log(`ok  ${name}`);
    }
    return ok;
}

const ROUTER = {
    version: 1,
    name: "packaging-demo",
    switching: "manual",
    routes: [
        { name: "deep-design", models: ["custom/plan"], effort: "high" },
        { name: "quick-edit", models: ["custom/flash"] },
    ],
};

console.log(`packaging: server on ${base} (token ${mask(token)}), isolated home ${home}`);

// ---- flow 1: save router ----------------------------------------------------
report(
    "1/6 POST /routers/save (token) -> 200; el router figura en GET /routers y en disco",
    await check("save router", async () => {
        const out = await post("routers/save", ROUTER);
        assert.equal(out.res.status, 200, `save status ${out.res.status}: ${out.text}`);
        assert.equal(out.json.router.name, ROUTER.name);
        assert.ok(out.json.revision, "save devuelve la nueva revision de routers");
        assert.equal(out.res.headers.get("cache-control"), "no-store", "el save responde no-store");

        const list = await get("routers");
        const names = (list.json.routers ?? []).map((r) => r.name);
        assert.ok(names.includes(ROUTER.name), `GET /routers contiene ${ROUTER.name}; got ${names.join(", ")}`);

        // Persistido dentro del home aislado, no en el árbol del usuario.
        const onDisk = JSON.parse(await readFile(join(home, "extensions", "model-router", "routers", `${ROUTER.name}.json`), "utf8"));
        assert.equal(onDisk.name, ROUTER.name);
        assertNoLeak(out.text, "el cuerpo 200 de /routers/save");
    })
);

// ---- flow 2: apply router -> pins land in GET /routing ----------------------
report(
    "2/6 POST /routers/apply -> 200; GET /routing refleja los pines del router",
    await check("apply router", async () => {
        const applied = await post("routers/apply", { name: ROUTER.name });
        assert.equal(applied.res.status, 200, `apply: ${applied.text}`);
        assert.ok(Object.keys(applied.json.matched ?? {}).length, "apply resolvió al menos una ruta");
        assert.deepEqual(applied.json.unresolved ?? [], [], "todo modelo de ruta resolvió contra el catálogo");
        assert.equal(applied.json.routing.activeRouter?.name, ROUTER.name, "el router aplicado queda activo");
        assert.equal(applied.json.routing.roles.plan.model, "custom/plan", "deep-design fija el pin de plan");

        const view = await get("routing");
        assert.equal(view.json.routing.activeRouter?.name, ROUTER.name, "GET /routing refleja el apply");

        const lastPush = appliedPins.at(-1);
        assert.equal(lastPush?.roles?.plan?.model, "custom/plan", "el push de subagent-settings lleva los pines");
        assertNoLeak(applied.text, "el cuerpo 200 de /routers/apply");
    })
);

// ---- flow 3: undo restores the pre-apply state ------------------------------
report(
    "3/6 POST /undo -> 200; restaura el estado previo al apply",
    await check("undo", async () => {
        const out = await post("undo", {});
        assert.equal(out.res.status, 200, `undo: ${out.text}`);
        assert.notEqual(out.json.routing.activeRouter?.name, ROUTER.name, "undo retiró el snapshot del router aplicado");

        const view = await get("routing");
        assert.notEqual(view.json.routing.activeRouter?.name, ROUTER.name, "GET /routing refleja el undo");
        assertNoLeak(out.text, "el cuerpo 200 de /undo");
    })
);

// ---- flow 4: pin a model via POST /routing ----------------------------------
let pinRevision;
report(
    "4/6 POST /routing (pin de modelo) -> 200; la nueva revision y el pin persisten en disco",
    await check("pin model", async () => {
        const saved = await post("routing", { roles: { plan: { model: "custom/strong", effort: "high" } } });
        assert.equal(saved.res.status, 200, `pin save: ${saved.text}`);
        assert.equal(saved.json.routing.roles.plan.model, "custom/strong", "el pin de plan queda fijado");
        assert.ok(saved.json.revision, "el save devuelve revision");
        pinRevision = saved.json.revision;

        const disk = JSON.parse(await readFile(join(artifacts, "routing.json"), "utf8"));
        assert.equal(disk.roles.plan.model, "custom/strong", "el pin está en disco dentro del home aislado");
        assertNoLeak(saved.text, "el cuerpo 200 de /routing (pin)");
    })
);

// ---- flow 5: verify 412 on unpin --------------------------------------------
//
// "Unpin" here is POST /reset, the endpoint that drops custom pins back to the
// catalog defaults. A second writer advances routing.json so the revision the
// pin was handed is stale; the unpin carrying that stale revision must be refused
// with 412 (and must NOT clobber the pin). Replaying the same unpin with the
// fresh revision then passes with 200, proving the guard is the revision and not
// the endpoint.
report(
    "5/6 412 en /reset (unpin) con revision obsoleta; sin pisar el pin, y 200 con revision fresca",
    await check("412 on unpin", async () => {
        // Second writer advances the file, invalidating pinRevision.
        const second = await post("routing", { roles: { execute: { model: "custom/flash", effort: "low" } } });
        assert.equal(second.res.status, 200, `segundo escritor: ${second.text}`);
        assert.notEqual(second.json.revision, pinRevision, "la revision avanzo tras el segundo write");

        const stale = await post("reset", { baseRevision: pinRevision });
        assert.equal(stale.res.status, 412, `esperaba 412, got ${stale.res.status}: ${stale.text}`);
        assert.equal(stale.json.conflict, true, "el 412 esta marcado como conflicto");
        assert.equal(stale.json.revision, second.json.revision, "el conflicto devuelve la revision actual");
        assert.equal(stale.json.routing?.roles?.plan?.model, "custom/strong", "el unpin obsoleto NO piso el pin");
        assert.equal(stale.res.headers.get("cache-control"), "no-store", "la respuesta 412 es no-store");
        assertNoLeak(stale.text, "el cuerpo 412 de /reset");

        // Same unpin, fresh revision -> 200: the reset actually drops the custom pin.
        const fresh = await post("reset", { baseRevision: second.json.revision });
        assert.equal(fresh.res.status, 200, `unpin con revision fresca: ${fresh.res.status}: ${fresh.text}`);
        assert.ok(fresh.json.revision, "el reset con If-Match valido devuelve revision");
        assert.notEqual(
            fresh.json.revision,
            second.json.revision,
            "el unpin aplicado avanzo la revision"
        );
        assertNoLeak(fresh.text, "el cuerpo 200 de /reset (unpin)");
    })
);

// ---- flow 6: GET /catalog ---------------------------------------------------
report(
    "6/6 GET /catalog -> 200 no-store; catalogo + diagnosticos, sin fuga del token",
    await check("catalog", async () => {
        const out = await get("catalog");
        assert.equal(out.res.status, 200, `GET /catalog: ${out.res.status}`);
        assert.equal(out.res.headers.get("cache-control"), "no-store", "el catalogo es no-store");
        assert.equal(out.json.catalog.source, STUB_CATALOG.source);
        assert.ok(Array.isArray(out.json.catalog.providers) && out.json.catalog.providers.length, "proveedores listados");
        const diag = out.json.diagnostics;
        assert.ok(diag, "diagnosticos presentes");
        assert.equal(typeof diag.modelCount, "number", "modelCount numerico");
        assert.ok(diag.roles, "tabla de disponibilidad por rol");
        assert.ok(Array.isArray(diag.degraded), "lista de pasos degradados (#120)");
        assert.equal(diag.degraded.length, 0, "ningun paso degradado durante esta ejecucion");
        assertNoLeak(out.text, "el payload de /catalog");
    })
);

// ---- teardown ---------------------------------------------------------------
// Best-effort (issue #143 idiom): close first, then remove, then report. A
// Windows EBUSY on the temp home warns instead of rejecting, so cleanup can never
// turn a green run red nor hide the flow results behind an unhandled rejection.
await closeServer(entry);
const cleanedUp = await removeTempDir(home);

// COPILOT_HOME isolation: the run wrote only under the throwaway home (outside
// the repo), and that home is gone (or warned about). The user's real files were
// never on this path, so there are no side effects. mkdtemp was created from
// tmpdir() directly, so the prefix is checked against tmpdir() (not realpathSync,
// which can return an 8.3 short name on Windows and break the comparison).
const homeUnderTmp = home.startsWith(tmpdir() + sep) && !home.startsWith(repoRoot);
if (!cleanedUp && existsSync(home)) console.warn(`packaging: warning: temp home still present after cleanup: ${home}`);

// A logged internal error means a handler threw and the client got a sanitized
// 500: a real failure even if the status assertions happened to pass.
if (failures.length) {
    console.error(`packaging: ${passed}/6 flows pass; ${failures.length} problem(s):`);
    for (const failure of failures) console.error(` - ${failure}`);
    process.exit(1);
}
if (!homeUnderTmp) {
    console.error(`packaging: FAIL isolation: temp home is not under the OS temp dir: ${home}`);
    process.exit(1);
}
console.log(`packaging: ok ${passed}/6 (isolated home verified, server killed, no side effects)`);

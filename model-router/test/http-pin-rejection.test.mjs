// Issue #397: HTTP integration of the 400 rejection for invalid model pins.
//
// pin-validation.test.mjs covers assertValidModelPins and the ClientError→400
// mapping at module level. This suite exercises the same circuit over real HTTP:
// a save whose patch carries a pin the catalog cannot confirm must come back as
// a 400 naming the offending id, routing.json must stay byte-identical after the
// rejection, and a valid save right afterwards must still land on disk. The
// /routers/save path is covered too: normalizeRouterDoc rejects an unresolvable
// route model with a ClientError before anything is written.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

// COPILOT_HOME must be set before the first import under test, so routing.mjs
// resolves ARTIFACT_DIR to this throwaway directory (same isolation as
// save-protection.test.mjs).
const home = await mkdtemp(join(tmpdir(), "model-router-397-http-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");

// Catalog seam: saveRouting/loadRouting validate against the detected catalog
// (routing-core.mjs), which the extension installs at startup. The test plays
// that role so the HTTP layer sees a real catalog with known model ids.
const CATALOG = [{
    models: [
        { id: "nanbuilders/qwen3.6" },
        { id: "nanbuilders/qwen3.8-flash" },
        { id: "nanbuilders/mimo-v2.6-flash" },
        { id: "nanbuilders/deepseek-v4-flash" },
        { id: "other/deepseek-v4-flash" }, // same basename under another provider → ambiguous
    ],
}];

const INITIAL_ROUTING = {
    version: 1,
    roles: { plan: { model: "nanbuilders/qwen3.6", effort: "high" } },
    subagents: { agents: {} },
};
await writeFile(routingFile, `${JSON.stringify(INITIAL_ROUTING, null, 2)}\n`);

const { setDefaultCatalogLoader } = await import("../routing-core.mjs");
setDefaultCatalogLoader(async () => CATALOG);

const { startServer } = await import("../server.mjs");

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({ providers: CATALOG[0].models.length ? [{ id: "nanbuilders", models: CATALOG[0].models }] : [], source: "test", fetchedAt: "2026-12-01T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    setDefaultCatalogLoader(null);
    await closeServer(entry);
    await removeTempDir(home);
});

const postJson = (path, body) =>
    fetch(`${entry.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });

// ---- POST /routing: the assertValidModelPins circuit over HTTP ----------------

test("POST /routing with an unknown pin answers 400 naming the id, disk untouched", async () => {
    const before = await readFile(routingFile, "utf8");
    const res = await postJson("routing", { roles: { execute: { model: "modelo-fantasma" } } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(String(body.error), /modelo-fantasma/, "the rejected id must appear in the error body");
    assert.match(String(body.error), /roles\.execute\.model/, "the rejection must name the pin location");
    assert.equal(await readFile(routingFile, "utf8"), before, "a rejected save must not touch routing.json");
});

test("POST /routing with an ambiguous bare pin answers 400 and keeps the old revision", async () => {
    const before = await readFile(routingFile, "utf8");
    const { revision } = await (await fetch(`${entry.url}routing`)).json();
    const res = await postJson("routing", { roles: { plan: { fallback: ["deepseek-v4-flash"] } } });
    assert.equal(res.status, 400);
    assert.match(String((await res.json()).error), /deepseek-v4-flash/);
    assert.equal(await readFile(routingFile, "utf8"), before);
    const after = await (await fetch(`${entry.url}routing`)).json();
    assert.equal(after.revision, revision, "the revision must not move after a rejection");
});

test("POST /routing with an invalid subagent pin answers 400 naming the id", async () => {
    const res = await postJson("routing", { subagents: { agents: { explore: { model: "otro-fantasma" } } } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(String(body.error), /otro-fantasma/);
    assert.match(String(body.error), /subagents\.agents\.explore\.model/);
});

test("a valid save right after a rejected one still lands and heals the bare id", async () => {
    const res = await postJson("routing", { roles: { execute: { model: "qwen3.8-flash", effort: "low" } } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.applied, true);
    assert.equal(body.routing.roles.execute.model, "nanbuilders/qwen3.8-flash");
    const onDisk = JSON.parse(await readFile(routingFile, "utf8"));
    assert.equal(onDisk.roles.execute.model, "nanbuilders/qwen3.8-flash");
});

// ---- POST /routers/save: normalizeRouterDoc strictModels over HTTP ------------

test("POST /routers/save with an unresolvable route model answers 400, nothing written", async () => {
    const before = await readFile(routingFile, "utf8");
    const routersBefore = await (await fetch(`${entry.url}routers`)).json();
    const res = await postJson("routers/save", {
        version: 1,
        name: "router-fantasma",
        routes: [{ name: "rapida", models: ["modelo-inexistente"] }],
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(String(body.error), /modelo-inexistente/, "the unresolvable model id must appear in the error body");
    const routersAfter = await (await fetch(`${entry.url}routers`)).json();
    assert.deepEqual(routersAfter.routers, routersBefore.routers, "the rejected router must not be written");
    assert.equal(await readFile(routingFile, "utf8"), before, "a router rejection must not touch routing.json");
});

test("POST /routers/save with a catalog-confirmed model still succeeds", async () => {
    const res = await postJson("routers/save", {
        version: 1,
        name: "router-valido",
        routes: [{ name: "rapida", models: ["qwen3.6"] }],
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.router.routes[0].models[0], "nanbuilders/qwen3.6");
    const routers = await (await fetch(`${entry.url}routers`)).json();
    assert.ok(routers.routers.some((r) => r.name === "router-valido"));
});

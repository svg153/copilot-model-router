// Issue #399: cobertura e2e del endpoint de catálogo de modelos.
// GET /catalog es la ruta real que consume el renderer; aquí se ejercita de
// extremo a extremo contra el servidor loopback con un COPILOT_HOME desechable:
// forma del response (catálogo enriquecido + diagnostics) y cache-control
// no-store (issue #107: los datos de routing/catálogo nunca se cachean).

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { base, setupLoopbackServer, stubCatalog, teardownLoopbackServer } from "./helpers.mjs";

before(async () => {
    await setupLoopbackServer();
});

after(async () => {
    await teardownLoopbackServer();
});

test("catalog: GET /catalog devuelve el catálogo enriquecido con la forma esperada", async () => {
    const res = await fetch(`${base()}catalog`);
    assert.equal(res.status, 200, "el catálogo responde 200");
    const payload = await res.json();

    // El cuerpo lleva el catálogo y sus diagnósticos.
    assert.ok(payload.catalog, "la respuesta incluye catalog");
    assert.ok(payload.diagnostics, "la respuesta incluye diagnostics");

    // Catálogo: proveedores con modelos enriquecidos (id/label/vendor/tier).
    const catalog = payload.catalog;
    assert.ok(Array.isArray(catalog.providers), "catalog.providers es un array");
    assert.ok(catalog.providers.length > 0, "hay al menos un proveedor");
    assert.equal(catalog.source, stubCatalog.source, "el origen del catálogo se propaga");
    assert.ok(catalog.fetchedAt, "el catálogo lleva fetchedAt");

    const models = catalog.providers.flatMap((provider) => {
        assert.ok(Array.isArray(provider.models), "cada proveedor trae models");
        return provider.models;
    });
    assert.ok(models.length > 0, "hay modelos en el catálogo");
    const ids = new Set();
    for (const model of models) {
        assert.equal(typeof model.id, "string", "cada modelo trae id");
        assert.ok(model.id, "el id del modelo no está vacío");
        assert.equal(typeof model.label, "string", "cada modelo trae label");
        assert.equal(typeof model.vendor, "string", "cada modelo trae vendor");
        assert.equal(typeof model.tier, "string", "cada modelo trae tier");
        ids.add(model.id);
    }
    // Los ids del catálogo stub sobreviven intactos hasta la respuesta.
    for (const expected of ["custom/flash", "custom/think", "custom/plan"]) {
        assert.ok(ids.has(expected), `el catálogo conserva ${expected}`);
    }

    // Diagnósticos: forma estable consumida por el canvas.
    const diag = payload.diagnostics;
    assert.equal(diag.source, stubCatalog.source, "diagnostics.source coincide con el catálogo");
    assert.equal(diag.modelCount, models.length, "diagnostics.modelCount cuenta los modelos");
    assert.ok(Array.isArray(diag.providers), "diagnostics.providers es un array");
    assert.ok(Array.isArray(diag.degraded), "withDegraded añade el array degraded");
});

test("catalog: GET /catalog responde con cache-control no-store (#107)", async () => {
    const res = await fetch(`${base()}catalog`);
    assert.equal(res.status, 200);
    // Todo response dinámico (sendJson) lleva no-store para que los datos de
    // routing/catálogo nunca queden retenidos en caché.
    assert.equal(res.headers.get("cache-control"), "no-store", "el catálogo no se cachea");
});

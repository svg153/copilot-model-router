// Issue #376: flujos de configuración/core (CLIENT_CORE + CLIENT_ACTIONS).
// Extraído de renderer-flows.test.mjs (líneas 468–840 grupo #165 y 929–957 #176).

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
    base,
    bootCore,
    flags,
    mountCoreClient,
    plain,
    revisionFromDisk,
    routingFromDisk,
    setupLoopbackServer,
    stubCatalog,
    teardownLoopbackServer,
    until,
    walkButtons,
} from "./helpers.mjs";

let ctx, entry;

before(async () => {
    ctx = await setupLoopbackServer();
    entry = ctx.entry;
});

after(async () => {
    await teardownLoopbackServer();
});

test("core: guardar la configuración sincroniza estado, revisión, disco y la barra de deshacer", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    const current = boot.routing.roles && boot.routing.roles.plan && boot.routing.roles.plan.model;
    const chosen = ["custom/flash", "custom/think", "custom/plan"].find((id) => id !== current);
    client.sandbox.state.roles.plan = { model: chosen, effort: "high" };
    client.markDirty();
    assert.match(client.status, /Hay cambios sin guardar/);
    assert.equal(client.tone, "warn");
    await client.doSave(false);
    const saved = client.posts()[0];
    assert.equal(saved.path, "/routing");
    assert.equal(saved.body.baseRevision, boot.routingRevision, "el guardado manda su baseRevision (#102)");
    assert.equal(saved.body.roles.plan.model, chosen);
    assert.match(client.status, /Guardado y aplicado a la sesión/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.dirty, false);
    assert.deepEqual(plain(client.sandbox.savedRouting), plain(client.sandbox.state), "tras guardar, savedRouting == state");
    const disk = await routingFromDisk();
    assert.equal(disk.roles.plan.model, chosen, "el servidor persistió el cambio");
    assert.equal(client.sandbox.routingRevision, await revisionFromDisk(), "la revisión adoptada es la del disco");
    assert.equal(client.renders, 1, "el guardado re-renderiza una vez");
    const labels = walkButtons(client.node("status")).map((b) => b.textContent);
    assert.ok(labels.includes("Deshacer último cambio"), "la barra ofrece deshacer el guardado");
    assert.ok(labels.includes("✕"), "el aviso se puede ocultar con ✕");
});

test("core: un pin por subagente viaja en el guardado del canvas y se persiste en el servidor", async () => {
    // UI-boundary complement to scripts/e2e.mjs flow 11 (raw HTTP): proves the
    // renderer's doSave (cloneConfig of the whole state) actually carries a
    // per-subagent pin to POST /routing and that the server persists it. Role
    // pins are covered by the previous test; subagent pins were not sent from a
    // mounted client before this (issue #335).
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    assert.equal(boot.routing.subagents?.agents?.["e2e-pin"], undefined, "el agente único no existe antes de fijarlo");

    const PIN_MODEL = "custom/think"; // exists in stubCatalog, so no model-healing
    client.sandbox.state.subagents = client.sandbox.state.subagents || { agents: {} };
    client.sandbox.state.subagents.agents = client.sandbox.state.subagents.agents || {};
    client.sandbox.state.subagents.agents["e2e-pin"] = { model: PIN_MODEL, effortLevel: "high", modelPolicy: "required" };
    client.markDirty();
    assert.match(client.status, /Hay cambios sin guardar/);

    await client.doSave(false);
    const saved = client.posts().find((p) => p.path === "/routing");
    assert.ok(saved, "el guardado hace POST /routing");
    assert.equal(saved.body.subagents?.agents?.["e2e-pin"]?.model, PIN_MODEL, "doSave manda el pin por subagente al servidor");
    assert.equal(saved.body.subagents?.agents?.["e2e-pin"]?.modelPolicy, "required", "modelPolicy viaja con el pin");
    assert.match(client.status, /Guardado y aplicado a la sesión/, "el guardado se reporta como aplicado");

    // The server persisted the pin; a fresh read (the disk, via GET) honors it.
    const disk = await routingFromDisk();
    assert.equal(disk.subagents?.agents?.["e2e-pin"]?.model, PIN_MODEL, "el servidor persistió el pin por subagente");
    assert.equal(disk.subagents?.agents?.["e2e-pin"]?.modelPolicy, "required", "la política exigente sobrevive al round-trip");
    assert.deepEqual(plain(client.sandbox.savedRouting), plain(client.sandbox.state), "tras guardar, savedRouting == state (incluye el pin)");
});

test("core: un 412 al guardar adopta la revisión del servidor y el modal permite descartar", async () => {
    const stale = await (await fetch(`${base()}routing`)).json();
    // «Otra ventana» escribe primero, sin pasar por el cliente montado.
    const other = plain(stale.routing);
    other.roles.plan = { model: "custom/think", effort: "high" };
    const external = await fetch(`${base()}routing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(other),
    });
    assert.equal(external.status, 200);
    const moved = await (await fetch(`${base()}routing`)).json();
    assert.notEqual(moved.revision, stale.revision, "el guardado externo movió la revisión");

    const boot = await bootCore();
    boot.routing = stale.routing;
    boot.routingRevision = stale.revision;
    const client = mountCoreClient(boot);
    client.sandbox.state.roles.plan = { model: "custom/flash", effort: "low" };
    await client.doSave(false);
    assert.equal(client.posts().length, 1);
    assert.equal(client.posts()[0].body.baseRevision, stale.revision, "manda la revisión rancia a propósito");
    assert.match(client.status, /Conflicto: otra ventana guardó antes/);
    assert.equal(client.tone, "err");
    assert.equal(client.modalCount, 1, "se abre exactamente un modal de conflicto");
    assert.ok(client.modalButtonTexts().includes("Sobrescribir de todas formas"));
    assert.equal(client.sandbox.routingRevision, moved.revision, "el 412 entrega la revisión real y se adopta");
    assert.deepEqual(plain(client.sandbox.savedRouting), plain(moved.routing));
    assert.equal(client.sandbox.state.roles.plan.model, "custom/flash", "el estado en pantalla se conserva hasta elegir");

    client.clickModalButton("Descartar mis cambios");
    await until(async () => /descartados/i.test(client.status), "discardPending nunca escribió el status");
    assert.equal(client.modalCount, 0, "descartar cierra el modal");
    assert.match(client.status, /Cambios locales descartados/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.dirty, false);
    assert.deepEqual(plain(client.sandbox.state), plain(moved.routing), "descartar recarga lo guardado en el servidor");
    assert.equal(client.posts().length, 1, "descartar solo hace un GET: no escribe en disco");
});

test("config: el toggle de idioma cambia UI_LANG, persiste mr-lang y traduce los textos dinámicos", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    assert.equal(client.lang, "es");
    assert.equal(client.sandbox.TIER_LABEL.low, "bajo");
    client.markDirty();
    assert.match(client.status, /Hay cambios sin guardar/);
    assert.equal(client.tone, "warn");
    client.clickLangToggle();
    assert.equal(client.lang, "en", "setLang actualiza el global UI_LANG");
    assert.equal(client.storage["mr-lang"], "en", "el idioma se persiste en localStorage «mr-lang»");
    assert.equal(client.htmlLang["data-lang"], "en");
    assert.equal(client.htmlLang.lang, "en");
    assert.equal(client.sandbox.TIER_LABEL.low, "low", "los langRefreshers recomponen TIER_LABEL");
    client.markDirty();
    assert.match(client.status, /Unsaved changes/);
    assert.ok(client.renders >= 1, "el toggle re-renderiza para traducir lo dinámico");
    client.clickLangToggle();
    assert.equal(client.lang, "es");
    assert.equal(client.sandbox.TIER_LABEL.low, "bajo");
    assert.equal(client.posts().length, 0, "cambiar de idioma no escribe nada en disco");
});

test("config: restaurar valores por defecto abre el modal de revisión y solo escribe al confirmar", async () => {
    const boot = await bootCore();
    const defaults = (await (await fetch(`${base()}defaults`)).json()).routing;
    const client = mountCoreClient(boot);
    // Garantizar un diff real state↔defaults pase lo que pase en el disco.
    const chosen = ["custom/flash", "custom/think", "custom/plan"]
        .find((id) => id !== (defaults.roles && defaults.roles.plan && defaults.roles.plan.model));
    client.sandbox.state.roles.plan = { model: chosen, effort: "high" };
    await client.doSave(false);
    const diskBeforeReset = await routingFromDisk();
    assert.equal(diskBeforeReset.roles.plan.model, chosen);
    const revisionBeforeReset = client.sandbox.routingRevision;

    await client.doReset();
    assert.ok(client.modalButtonTexts().includes("Restaurar"), "el modal de reset usa el texto «Restaurar»");
    assert.equal(client.modalCount, 1);
    assert.equal(client.posts().length, 1, "sin confirmar no hay /reset: solo se grabó el guardado previo");
    client.clickModalButton("Restaurar");
    await until(async () => /restaurados/i.test(client.status), "confirmar el reset nunca escribió el status");
    assert.equal(client.modalCount, 0, "confirmar cierra el modal");
    assert.deepEqual(client.posts().map((p) => p.path), ["/routing", "/reset"]);
    assert.equal(client.posts()[1].body.baseRevision, revisionBeforeReset, "el reset también protege contrawrites (#102)");
    assert.match(client.status, /Valores por defecto restaurados/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.dirty, false);
    assert.deepEqual(plain(client.sandbox.state), plain(defaults));
    assert.deepEqual(plain(await routingFromDisk()), plain(defaults), "el disco quedó en los valores por defecto");
});

test("core: refreshCatálogo distingue respaldo de directo y refreshData actualiza catálogo y datos", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot);
    await client.refreshCatalog();
    assert.match(client.catalogStatus, /solo hay disponible el catálogo de respaldo/);
    assert.equal(client.catalogTone, "warn", "el catálogo de respaldo se avisa, no se vende como éxito");
    assert.deepEqual(plain(client.sandbox.catalog), plain(stubCatalog.providers));
    stubCatalog.source = "live";
    try {
        await client.refreshCatalog();
        assert.match(client.catalogStatus, /Lista de modelos actualizada/);
        assert.equal(client.catalogTone, "ok");
        assert.equal(client.sandbox.catalogSnapshot.source, "live", "el snapshot del cliente se refresca");
    } finally {
        stubCatalog.source = "fallback";
    }
    await client.refreshData();
    assert.match(client.status, /Datos actualizados/);
    assert.equal(client.tone, "ok");
    assert.equal(client.sandbox.benchSource, "none");
    const paths = client.requests.map((r) => r.path.split("?")[0]);
    assert.ok(paths.includes("/catalog") && paths.includes("/data"), "ambos extremos de datos se piden al servidor");
    assert.equal(client.posts().length, 0, "refrescar es de solo lectura");
});

test("inter-módulos: un guardado degradado (#120) deja el cliente usable para el undo posterior, en inglés (#142)", async () => {
    const boot = await bootCore();
    const client = mountCoreClient(boot, { uiLang: "en" });
    const current = boot.routing.roles && boot.routing.roles.plan && boot.routing.roles.plan.model;
    const chosen = ["custom/flash", "custom/think", "custom/plan"].find((id) => id !== current);
    flags.subagentSettingsFail = true;
    try {
        client.sandbox.state.roles.plan = { model: chosen, effort: "high" };
        client.markDirty();
        await client.doSave(false);
        assert.equal(client.posts()[0].path, "/routing");
        assert.match(client.status, /Saved, but it couldn't be applied to the active session/);
        assert.equal(client.tone, "warn", "el degradado se muestra en warn, no como éxito");
        const diskAfterSave = await (await fetch(`${base()}routing`)).json();
        assert.equal(client.sandbox.routingRevision, diskAfterSave.revision, "el 200 degradado entrega revisión fresca: el cliente no queda rancio (#142)");
        assert.equal(client.sandbox.state.roles.plan.model, chosen, "el cambio sí persistió a pesar del apply fallido");
        assert.equal(client.sandbox.dirty, false);
    } finally {
        flags.subagentSettingsFail = false;
    }
    await client.doUndo();
    assert.deepEqual(client.posts().map((p) => p.path), ["/routing", "/undo"]);
    assert.match(client.status, /Last change undone/);
    assert.equal(client.tone, "ok");
    const diskAfterUndo = await routingFromDisk();
    assert.equal(diskAfterUndo.roles.plan.model, current, "el undo revierte el guardado degradado");
    assert.equal(client.sandbox.routingRevision, await revisionFromDisk());
    assert.equal(client.sandbox.state.roles.plan.model, current);
});

test("core: los chips del filtro de modelos salen de isPicked, definido en el propio core (#176)", async () => {
    const boot = await bootCore();
    // El boot ya no puede apoyarse en un isPicked inyectado desde el harness:
    // sin la definición del core, renderFilterBar lanza ReferenceError y el
    // montaje revienta justo aquí.
    const client = mountCoreClient(boot);
    const nodeText = (node) => (node.tag === "#text"
        ? String(node.textContent)
        : (node.children || []).map(nodeText).join(""));
    const chips = () => walkButtons(client.node("modelFilter"))
        .map((b) => ({ label: nodeText(b), pressed: b.attrs["aria-pressed"] }))
        .sort((a, b) => a.label.localeCompare(b.label));
    assert.deepEqual(chips(), [
        { label: "Flash", pressed: "true" },
        { label: "Plan", pressed: "true" },
        { label: "Think", pressed: "true" },
    ], "sin filtro de picks todos los modelos visibles están picked");

    const flash = chips().find((c) => c.label === "Flash");
    const flashButton = walkButtons(client.node("modelFilter")).find((b) => nodeText(b) === "Flash");
    assert.ok(flash && flashButton);
    flashButton.onclick();
    assert.deepEqual(Object.keys(client.sandbox.filters.picked).sort(), ["customplan", "customthink"],
        "togglePick siembra el set con lo visible y retira solo el modelo pulsado");
    assert.deepEqual(chips(), [
        { label: "Plan", pressed: "true" },
        { label: "Think", pressed: "true" },
    ], "el chip retirado deja de renderizarse y los demás siguen presionados");
});

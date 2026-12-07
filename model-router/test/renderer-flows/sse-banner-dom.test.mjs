// Issue #376: el banner SSE se sincroniza con el estado real del DOM (#236).
// Extraído de renderer-flows.test.mjs (líneas 1252–1312).
// Issue #467: los rechazos del mock ahora son async (refuse + flush).

import assert from "node:assert/strict";
import test from "node:test";
import { mountSseClient } from "./helpers.mjs";

test("sse: un nodo obsoleto con el flag en false se barre al ocultar (#236)", () => {
    const client = mountSseClient();
    assert.equal(client.sandbox.sseStaleBannerShown, false);
    // Otro componente dejo un banner huerfano en el DOM sin que el cliente lo sepa.
    const orphan = client.sandbox.document.createElement("div");
    orphan.id = "sseStaleBanner";
    client.hostNode.append(orphan);
    assert.equal(client.hostNode.children.length, 1);

    client.sandbox.sseHideStaleBanner();
    assert.equal(client.hostNode.children.length, 0, "el nodo huerfano desaparece aunque el flag dijera oculto");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
});

test("sse: show no duplica nodos y refresca el texto del banner vivo (#236)", async () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) await client.fatalRejection();
    await client.armReconnect(); // quinto rechazo => banner visible
    assert.equal(client.hostNode.children.length, 1);

    // Alguien corrompio el texto del banner (quedo obsoleto).
    const shown = client.hostNode.children[0];
    shown.textContent = "texto obsoleto";
    // El flag se desincronizo: dice oculto aunque el nodo siga en el DOM.
    client.sandbox.sseStaleBannerShown = false;

    client.sandbox.sseShowStaleBanner();
    assert.equal(client.hostNode.children.length, 1, "no se inserta un segundo banner");
    assert.equal(client.createdNodes.length, 1, "no se creo ningun nodo nuevo");
    assert.match(shown.textContent, /Reabre el panel/, "el texto del banner vivo se refresca");
    assert.equal(client.sandbox.sseStaleBannerShown, true, "el flag se reconcilia con el DOM");
});

test("sse: si el nodo fue retirado del DOM, show lo vuelve a insertar (#236)", async () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) await client.fatalRejection();
    await client.armReconnect(); // banner visible, flag en true
    assert.equal(client.hostNode.children.length, 1);

    // Otro componente vacio el contenedor del banner sin avisar al cliente.
    client.hostNode.replaceChildren();
    client.sandbox.sseShowStaleBanner();
    assert.equal(client.hostNode.children.length, 1, "el aviso se restablece porque el DOM dice que no esta");
    assert.equal(client.createdNodes.length, 2, "el nodo desconectado no cuenta: se fabrica un banner nuevo");
});

test("sse: hide barre tambien los banners duplicados (#236)", () => {
    const client = mountSseClient();
    client.sandbox.sseShowStaleBanner();
    const first = client.hostNode.children[0];
    assert.ok(first, "show inserta el banner");
    // Duplicado historico con el marcador, pero sin el id (otro script se lo cambio).
    const dup = client.sandbox.document.createElement("div");
    dup.setAttribute("data-sse-stale-banner", "");
    client.hostNode.append(dup);
    assert.equal(client.hostNode.children.length, 2);

    client.sandbox.sseHideStaleBanner();
    assert.equal(client.hostNode.children.length, 0, "ni el banner ni el duplicado sobreviven a hide");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
});

// Issue #376: el timer de reconexión SSE se cancela al cerrar la página (#194).
// Extraído de renderer-flows.test.mjs (líneas 1084–1164).

import assert from "node:assert/strict";
import test from "node:test";
import { mountSseClient } from "./helpers.mjs";

test("sse: el cliente del canvas queda listo para los handlers de ciclo de vida (#194)", () => {
    const client = mountSseClient();
    assert.equal(client.state.sources.length, 1, "el arranque abre la primera fuente SSE");
    assert.deepEqual(Object.keys(client.state.listeners).sort(), ["pagehide", "pageshow", "unload"],
        "connectEvents registra pagehide, pageshow y unload");
    assert.equal(client.pending().length, 0, "sin errores no hay timers de reconexión pendientes");
});

test("sse: pagehide cancela el timer de reconexión pendiente (#194)", () => {
    const client = mountSseClient();
    const rejected = client.armReconnect();
    assert.equal(client.state.sources.length, 1, "con el timer pendiente no se ha abierto otra fuente");
    const pending = client.pending();
    assert.equal(pending.length, 1, "el rechazo dejó un timer de reconexión en el aire");
    assert.ok(rejected.closed, "el onerror cerró la fuente rechazada");
    const clearedBefore = client.state.cleared.length;

    client.fire("pagehide");
    assert.equal(client.pending().length, 0, "pagehide canceló el timer pendiente");
    assert.equal(client.state.cleared.length, clearedBefore + 1, "se invocó clearTimeout");
    assert.equal(client.state.cleared[client.state.cleared.length - 1], pending[0].id,
        "se canceló exactamente el id del backoff");
    assert.equal(client.state.sources.length, 1, "el cierre no reabre el stream");
});

test("sse: pagehide cierra la fuente viva y unload respalda sin duplicar el cierre (#194)", () => {
    const client = mountSseClient();
    client.fatalRejection();
    assert.equal(client.state.sources.length, 2, "el backoff reabrió tras el rechazo");
    assert.equal(client.pending().length, 0, "la fuente viva está conectada, sin timer en el aire");

    client.fire("pagehide");
    assert.ok(client.state.sources[1].closed, "pagehide cierra la fuente viva");
    const closedAfterPagehide = client.state.closedCount;

    // unload puede llegar después del pagehide en el mismo cierre de página.
    client.fire("unload");
    client.fire("unload");
    assert.equal(client.state.closedCount, closedAfterPagehide, "el cierre repetido no cierra dos veces");
    assert.equal(client.state.sources.length, 2, "pagehide/unload no reabren la fuente");
    assert.equal(client.pending().length, 0, "ningún timer sobrevive al cierre");
});

test("sse: unload a secas (navegador sin pagehide) también cancela el timer (#194)", () => {
    const client = mountSseClient();
    client.armReconnect();
    assert.equal(client.pending().length, 1);
    client.fire("unload");
    assert.equal(client.pending().length, 0, "unload cancela el backoff pendiente");
});

test("sse: tras el cierre de página un onerror tardío no rearma el backoff (#194)", () => {
    const client = mountSseClient();
    client.fatalRejection();
    client.fire("pagehide");
    assert.equal(client.pending().length, 0);

    // La fuente viva puede disparar onerror mientras la página se destruye.
    const live = client.state.sources[client.state.sources.length - 1];
    live.readyState = client.EventSource.CLOSED;
    live.onerror();
    assert.equal(client.pending().length, 0, "no se programa una reconexión tras pagehide");
    assert.equal(client.state.sources.length, 2, "tampoco se abre una fuente nueva");
});

test("sse: pageshow persistido reabre el stream y el no persistido no (#194)", () => {
    const client = mountSseClient();
    client.fatalRejection();
    client.fire("pagehide");
    assert.equal(client.state.sources.length, 2);

    // Restauración desde bfcache: el navegador ya cerró la fuente, hay que reabrir.
    client.fire("pageshow", { persisted: true });
    assert.equal(client.state.sources.length, 3, "pageshow persisted reabre el SSE");
    assert.equal(client.state.sources[2].readyState, client.EventSource.CONNECTING);

    // Un pageshow ordinario (navegación normal) no debe duplicar conexiones.
    client.fire("pageshow", { persisted: false });
    client.fire("pageshow");
    assert.equal(client.state.sources.length, 3, "solo el pageshow persistido reabre el stream");
});

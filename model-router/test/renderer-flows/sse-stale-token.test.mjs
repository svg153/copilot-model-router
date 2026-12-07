// Issue #376: SSE stale-token handling (#214).
// Extraído de renderer-flows.test.mjs (líneas 1172–1244).
// Issue #467: el mock ya no usa EventSource; los rechazos se simulan con
// fetch refuse() + flush() y la reapertura con accept()/networkError().

import assert from "node:assert/strict";
import test from "node:test";
import { mountSseClient } from "./helpers.mjs";

test("sse: el contador de rechazos incrementa y el backoff sigue hasta el umbral (#214)", async () => {
    const client = mountSseClient();
    assert.equal(client.sandbox.SSE_GIVE_UP_AFTER_FAILURES, 5);
    // Rechazos 1..4: cada uno programa el siguiente retardo exponencial y
    // todavía no hay banner (el umbral es el quinto rechazo consecutivo).
    const delays = [1000, 2000, 4000, 8000];
    for (let i = 0; i < delays.length; i += 1) {
        await client.armReconnect();
        const timers = client.pending();
        assert.equal(timers.length, 1, `el rechazo ${i + 1} programa un reintento`);
        assert.equal(timers[0].ms, delays[i], `el rechazo ${i + 1} usa el backoff exponencial`);
        assert.equal(client.createdNodes.length, 0, "todavía no se creó ningún banner");
        client.drainReconnect();
    }
    assert.equal(client.state.sources.length, 5, "cuatro reintentos tras el arranque");
});

test("sse: tras 5 rechazos consecutivos se rinde, avisa una sola vez y no reabre (#214)", async () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) await client.fatalRejection();
    // Quinto rechazo consecutivo: adiós al bucle infinito de token rancio.
    await client.armReconnect();
    assert.equal(client.pending().length, 0, "no se programa un sexto reintento");
    assert.equal(client.state.sources.length, 5, "no se abre una fuente nueva al rendirse");
    assert.equal(client.createdNodes.length, 1, "el aviso aparece una sola vez");
    const banner = client.hostNode.children[0];
    assert.equal(banner.id, "sseStaleBanner");
    assert.equal(banner.className, "banner");
    assert.equal(banner.getAttribute("role"), "alert");
    assert.match(banner.textContent, /Reabre el panel/, "reutiliza la guía del path 401/403");
    assert.doesNotMatch(banner.textContent, /test-token/, "el token nunca aparece en el aviso");
    assert.equal(client.sandbox.sseStaleBannerShown, true);
    // Errores tardíos de fuentes viejas no duplican el aviso ni rearman el bucle.
    const extra = client.state.sources[0];
    extra.refuse(503);
    await client.flush();
    assert.equal(client.createdNodes.length, 1, "el banner no se duplica");
    assert.equal(client.pending().length, 0, "seguimos sin reintentos en el aire");
});

test("sse: una apertura correcta rearma el contador y oculta el aviso (#214)", async () => {
    const client = mountSseClient();
    for (let i = 0; i < 4; i += 1) await client.fatalRejection();
    await client.armReconnect(); // quinto rechazo => banner visible, cliente rendido
    assert.equal(client.hostNode.children.length, 1);

    // Regreso desde bfcache: reabre el stream y quita el aviso.
    client.fire("pageshow", { persisted: true });
    assert.equal(client.hostNode.children.length, 0, "pageshow persisted oculta el banner");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
    const revived = client.state.sources[client.state.sources.length - 1];
    assert.equal(revived.url, "/events", "la reapertura va a la URL sin token (#467)");
    assert.equal(revived.settled, false, "la reapertura es una apertura fetch en vuelo");

    // El servidor vuelve a rechazar: el contador arranca de cero, así que
    // cuatro rechazos más siguen reintentando sin duplicar el aviso.
    for (let i = 0; i < 4; i += 1) await client.fatalRejection();
    assert.equal(client.createdNodes.length, 1, "no se avisa antes de tiempo tras rearmar");
    await client.armReconnect();
    assert.equal(client.createdNodes.length, 2, "el quinto rechazo reavisa tras rearmar");
});

test("sse: una respuesta 200 oculta el banner si la conexión se recupera sola (#214/#467)", async () => {
    const client = mountSseClient();
    await client.armReconnect(); // rechazo 1 => timer de backoff
    client.drainReconnect(); // el backoff abre una fuente fetch nueva, en vuelo
    // Escenario del bug: el banner quedó visible (p.ej. un aviso anterior) y
    // una apertura fetch correcta (200) lo limpia.
    client.sandbox.sseShowStaleBanner();
    assert.equal(client.hostNode.children.length, 1);
    const revived = client.state.sources[client.state.sources.length - 1];
    revived.accept(200);
    await client.flush();
    assert.equal(client.hostNode.children.length, 0, "la respuesta 200 oculta el banner");
    assert.equal(client.sandbox.sseStaleBannerShown, false);
});

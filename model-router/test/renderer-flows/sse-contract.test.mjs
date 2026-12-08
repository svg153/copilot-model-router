// Issue #711: contrato explícito renderer↔server y fallback defensivo del
// canvas ante mensajes desconocidos o malformados. Dos capas:
//   1. los frames reales que emite el server (broadcastRouting tras un apply)
//      se validan contra renderer/message-contract.mjs — el emisor respeta el
//      contrato;
//   2. el cliente SSE embebido (montado con mountSseClient, el mismo string que
//      se sirve al navegador) descarta en silencio tipos desconocidos, JSON
//      roto y payloads que no son objeto plano, sin pisar el estado conocido.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import {
    base,
    mountSseClient,
    plain,
    seedRouter,
    setupLoopbackServer,
    teardownLoopbackServer,
} from "./helpers.mjs";
import { validateSseMessage } from "../../renderer/message-contract.mjs";

let ctx, entry;

before(async () => {
    ctx = await setupLoopbackServer();
    entry = ctx.entry;
    await seedRouter({
        version: 1,
        name: "contract",
        switching: "manual",
        routes: [{ name: "route-a", models: ["custom/flash"] }],
    });
});

after(async () => {
    await teardownLoopbackServer();
});

const sseFrame = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

test("el server emite frames routing que validan contra el contrato (#711)", async () => {
    const captured = [];
    const sink = { write: (payload) => captured.push(String(payload)), destroy() {} };
    entry.clients.add(sink);
    try {
        const res = await fetch(`${base()}routers/apply`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: JSON.stringify({ name: "contract" }),
        });
        assert.equal(res.status, 200, `apply: ${res.status}`);
        assert.ok(captured.length > 0, "el apply propagó al menos un frame");
        for (const frame of captured) {
            const m = /^event: ([^\n]+)\ndata: ([\s\S]+)\n\n$/.exec(frame);
            assert.ok(m, `el frame emitido es un evento SSE con data JSON: ${frame.slice(0, 40)}`);
            const result = validateSseMessage({ type: m[1], data: JSON.parse(m[2]) });
            assert.equal(result.ok, true,
                `el frame del server cumple el contrato: ${result.errors.join("; ")}`);
            assert.equal(result.kind, "message", "el server usa la forma envoltorio vigente");
        }
    } finally {
        entry.clients.delete(sink);
    }
});

test("el cliente descarta un tipo de evento desconocido sin tocar el estado", async () => {
    const client = mountSseClient();
    const src = client.state.sources[0];
    src.accept(200);
    await client.flush();

    src.pushFrame(sseFrame("widgets", { anything: true }));
    await client.flush();
    assert.equal(client.sandbox.state, null, "un tipo fuera del contrato no se aplica");
    assert.equal(client.sandbox.routingRevision, "", "la revision conocida tampoco se pisa");
});

test("el cliente descarta un frame con JSON malformado", async () => {
    const client = mountSseClient();
    const src = client.state.sources[0];
    src.accept(200);
    await client.flush();

    src.pushFrame('event: routing\ndata: {"routing":\n\n');
    await client.flush();
    assert.equal(client.sandbox.state, null, "JSON roto se ignora sin romper el parser");
});

test("el fallback defensivo rechaza payloads que no son objeto plano", async () => {
    const client = mountSseClient();
    const src = client.state.sources[0];
    src.accept(200);
    await client.flush();

    src.pushFrame(sseFrame("routing", [1, 2, 3]));
    await client.flush();
    assert.equal(client.sandbox.state, null, "un array no es un estado de routing válido");

    src.pushFrame(sseFrame("routing", "no-es-objeto"));
    await client.flush();
    assert.equal(client.sandbox.state, null, "una string no es un estado de routing válido");

    src.pushFrame(sseFrame("routing", null));
    await client.flush();
    assert.equal(client.sandbox.state, null, "null no es un estado de routing válido");
});

test("comentarios y hint retry no interfieren; el routing válido sigue aplicándose", async () => {
    const client = mountSseClient();
    const src = client.state.sources[0];
    src.accept(200);
    await client.flush();

    // Heartbeat (":" — issue #163) y hint retry: ambos ignorados por el cliente.
    src.pushFrame(":\n\n");
    src.pushFrame("retry: 30000\n\n");
    await client.flush();
    assert.equal(client.sandbox.state, null, "comment y retry no son mensajes del contrato");

    // El siguiente frame routing sí se aplica: el descarte previo no corrompió
    // el buffer ni el estado.
    src.pushFrame(sseFrame("routing", { routing: { roles: {} }, revision: "r-711", routersUndos: 2 }));
    await client.flush();
    assert.deepEqual(plain(client.sandbox.state), { roles: {} }, "el routing del frame se aplica");
    assert.equal(client.sandbox.routingRevision, "r-711", "la revision viaja con el frame");
});

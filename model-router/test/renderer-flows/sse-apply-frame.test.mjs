// Issue #387: tras /routers/apply, las pestañas vivas reciben el frame SSE
// `routing` con el pin aplicado y activeRouter — no solo la profundidad del
// chip de undo (cubierta en sse-broadcast.test.mjs, issue #181). Un apply
// remoto debe dejar a la otra pestaña con el estado routing completo.

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
    base,
    seedRouter,
    setupLoopbackServer,
    teardownLoopbackServer,
} from "./helpers.mjs";

let ctx, entry;

before(async () => {
    ctx = await setupLoopbackServer();
    entry = ctx.entry;
    // seedRouter escribe el fichero sin snapshots: el flujo no depende de la pila.
    await seedRouter({
        version: 1,
        name: "sse-apply",
        switching: "manual",
        routes: [
            { name: "deep-design", models: ["custom/plan"], effort: "high" },
            { name: "quick-edit", models: ["custom/flash"] },
        ],
    });
});

after(async () => {
    await teardownLoopbackServer();
});

test("sse: el apply remoto emite un frame routing con el pin y activeRouter (#387)", async () => {
    const captured = [];
    const sink = { write: (payload) => captured.push(String(payload)), destroy() {} };
    entry.clients.add(sink);
    try {
        const res = await fetch(`${base()}routers/apply`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: JSON.stringify({ name: "sse-apply" }),
        });
        assert.equal(res.status, 200, `apply: ${res.status}`);
        const applied = await res.json();
        assert.equal(applied.routing.roles.plan.model, "custom/plan");

        const frames = [];
        for (const frame of captured) {
            const m = /^event: routing\ndata: ([\s\S]*)\n\n$/.exec(frame);
            if (m) frames.push(JSON.parse(m[1]));
        }
        assert.ok(frames.length >= 1, "el apply propagó al menos un frame routing");
        const latest = frames.at(-1);
        assert.equal(latest.routing.roles.plan.model, "custom/plan", "el frame lleva el pin aplicado");
        assert.equal(latest.routing.roles.plan.effort, "high", "el effort del router viaja en el frame");
        assert.equal(latest.routing.activeRouter?.name, "sse-apply", "activeRouter viaja en el frame");
        assert.ok(latest.revision, "el frame lleva la revisión de routing.json");
        assert.equal(applied.revision, latest.revision, "la revisión del frame es la misma que la respuesta HTTP");
    } finally {
        entry.clients.delete(sink);
    }
});

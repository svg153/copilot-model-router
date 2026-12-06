// Issue #376: el chip de undo se sincroniza entre pestañas vía broadcast SSE.
// Extraído de renderer-flows.test.mjs (líneas 842–927, issue #181).

import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
    base,
    mountRoutersClient,
    seedRouter,
    serverSnapshot,
    setupLoopbackServer,
    teardownLoopbackServer,
} from "./helpers.mjs";

let ctx, entry;

before(async () => {
    ctx = await setupLoopbackServer();
    entry = ctx.entry;
    // Seed a router so the folder is non-empty: the server skips the undo
    // snapshot on the very first creation over an empty folder (no prior state).
    await seedRouter({ version: 1, name: "seed", switching: "manual", routes: [{ name: "seed-route", models: ["custom/flash"] }] });
});

after(async () => {
    await teardownLoopbackServer();
});

test("el broadcast SSE sincroniza el chip de undo en otra pestaña (#181)", async () => {
    // Deja la pila de snapshots a cero para partir de un chip conocido.
    let resetGuard = 0;
    while ((await serverSnapshot()).undos > 0 && resetGuard < 20) {
        await fetch(`${base()}routers/undo`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: "{}",
        });
        resetGuard += 1;
    }
    assert.equal((await serverSnapshot()).undos, 0, "pila vacía antes del flujo");

    const captured = [];
    const sink = { write: (payload) => captured.push(String(payload)), destroy() {} };
    entry.clients.add(sink);
    try {
        const routers = mountRoutersClient({ routersUndos: 0 });
        routers.renderRouters();
        assert.equal(routers.undoCount, "0");
        assert.match(routers.undoText, /^No queda ningún snapshot que deshacer$/);

        const parseFrames = () => {
            const out = [];
            for (const frame of captured) {
                const m = /^event: routing\ndata: ([\s\S]*)\n\n$/.exec(frame);
                if (m) out.push(JSON.parse(m[1]));
            }
            return out;
        };
        const latestDepth = () => {
            const frames = parseFrames();
            return frames.length ? frames[frames.length - 1].routersUndos : undefined;
        };
        const postRouter = async (path, body) => {
            const res = await fetch(`${base()}${path}`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                body: JSON.stringify(body),
            });
            assert.ok(res.ok, `${path} respondió ${res.status}`);
            return res.json();
        };

        // Guardado remoto (pestaña A): empuja el primer nivel de la pila.
        captured.length = 0;
        const saved = await postRouter("routers/save", {
            name: "sync-chip",
            version: 1,
            switching: "manual",
            routes: [{ name: "cheap-docs", models: ["custom/flash"] }],
            baseRevision: (await serverSnapshot()).revision,
        });
        assert.equal(saved.undos, 1, "la respuesta del save lleva la profundidad nueva");
        assert.equal(latestDepth(), 1, "el broadcast propaga routersUndos=1");
        routers.applyBroadcast(parseFrames().at(-1));
        assert.equal(routers.undoCount, "1", "la pestaña B refleja el undo disponible remoto");
        assert.match(routers.undoText, /^Deshacer disponible: 1$/);

        // Undo remoto: la pila vuelve a cero y el chip debe bajar.
        captured.length = 0;
        const undone = await postRouter("routers/undo", {});
        assert.equal(undone.undos, 0, "el undo vacía la pila");
        assert.equal(latestDepth(), 0, "el broadcast propaga routersUndos=0");
        routers.applyBroadcast(parseFrames().at(-1));
        assert.equal(routers.undoCount, "0");
        assert.match(routers.undoText, /^No queda ningún snapshot que deshacer$/);

        // Un frame sin routersUndos (routing-only) no debe pisar el valor conocido.
        routers.applyBroadcast({ routing: {}, revision: "absent" });
        assert.equal(routers.undoCount, "0", "un frame sin profundidad conserva la última conocida");
    } finally {
        entry.clients.delete(sink);
    }
    const cleaned = await serverSnapshot();
    assert.equal(cleaned.undos, 0, "el flujo deja la pila vacía para los demás tests");
    assert.ok(!cleaned.names.includes("sync-chip"), "el router creado se deshace al final");
});

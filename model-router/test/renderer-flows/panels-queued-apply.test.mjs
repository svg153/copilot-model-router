// Issue #997: e2e del renderer para el «apply encolado» — Ctrl+Enter con el
// chunk lazy del panel Routers todavía sin cargar. Es la mitad cliente de la
// issue #997 (la mitad HTTP vive en e2e-lazy-panels.test.mjs).
//
// Flujo real exercised en sandbox (mountCoreClient sobre el servidor
// loopback):
//
//   1. Encolado: Ctrl+Enter con doApplyRouter aún indefinido → la acción se
//      encola en panelChunks.routers.queue, el chunk se inyecta UNA vez como
//      <script src="/panels/routers.js"> en document.head y NO se hace ningún
//      POST (el apply nunca escribe sin chunk + confirmación).
//   2. Un segundo Ctrl+Enter mientras el chunk descarga no duplica la
//      inyección del script: solo crece la cola.
//   3. El chunk aterriza (load) → la cola se vacía (flush) y el apply encolado
//      se completa: doApplyRouter corre, pide el preview al servidor real
//      (/routers/apply-preview) y abre el modal de confirmación — sin POST
//      hasta que el usuario confirma.
//   4. Chunk en error → status "failed" con la cola conservada; un nuevo
//      Ctrl+Enter reintenta la inyección (segundo script) y la cola sigue
//      viva hasta que el chunk carga.
import assert from "node:assert/strict";
import { runInContext } from "node:vm";
import test, { after, before } from "node:test";
import { CLIENT_ROUTERS } from "../../renderer/routing-view.mjs";
import { setupLoopbackServer, teardownLoopbackServer, bootCore, mountCoreClient, seedRouter, until } from "./helpers.mjs";

before(async () => {
    await setupLoopbackServer();
    await seedRouter({
        version: 1,
        name: "alpha",
        switching: "manual",
        routes: [{ name: "planning", models: ["custom/think"], effort: "high" }],
    });
});

after(async () => {
    await teardownLoopbackServer();
});

function pressApplyShortcut(mount) {
    let prevented = false;
    mount.sandbox.handleGlobalShortcut({
        key: "Enter",
        ctrlKey: true,
        defaultPrevented: false,
        target: { tagName: "DIV" },
        preventDefault() { prevented = true; this.defaultPrevented = true; },
    });
    return prevented;
}

async function bootWithRouter() {
    // applyRouterShortcutTarget cae a routers[0].name de BOOT cuando el chunk
    // aún no aporta activeRouterName (issue #981): el boot lleva un router.
    const boot = await bootCore();
    boot.routers = [{ name: "alpha" }];
    return mountCoreClient(boot);
}

test("apply encolado: Ctrl+Enter con el chunk routers sin cargar encola la acción e inyecta el script una vez (#997)", async () => {
    const mount = await bootWithRouter();
    const chunk = mount.sandbox.panelChunks.routers;
    assert.equal(chunk.status, "idle", "el chunk arranca inactivo");
    assert.equal(typeof mount.sandbox.doApplyRouter, "undefined", "doApplyRouter aún no existe antes del chunk");

    assert.equal(pressApplyShortcut(mount), true, "Ctrl+Enter hace preventDefault");
    assert.equal(chunk.status, "loading", "el chunk pasa a loading");
    assert.equal(chunk.queue.length, 1, "el apply queda encolado detrás del chunk");
    assert.equal(mount.headScripts.length, 1, "un único <script> inyectado en document.head");
    assert.equal(mount.headScripts[0].tag, "script");
    assert.equal(mount.headScripts[0].src, "/panels/routers.js", "el script apunta al chunk lazy del panel");
    assert.equal(mount.headScripts[0].parentNode, mount.sandbox.document.head, "el script vive en <head>");
    assert.deepEqual(mount.posts(), [], "sin chunk no se escribe nada en el servidor");
});

test("apply encolado: un segundo Ctrl+Enter no duplica la inyección mientras el chunk descarga (#997)", async () => {
    const mount = await bootWithRouter();
    pressApplyShortcut(mount);
    pressApplyShortcut(mount);
    const chunk = mount.sandbox.panelChunks.routers;
    assert.equal(chunk.status, "loading");
    assert.equal(mount.headScripts.length, 1, "status loading → no se reinyecta el script");
    assert.equal(chunk.queue.length, 2, "la acción se encola de nuevo (dos callbacks pendientes)");
});

test("apply encolado: cuando el chunk aterriza la cola se vacía y el apply encolado se completa hasta el modal de preview (#997)", async () => {
    const mount = await bootWithRouter();
    pressApplyShortcut(mount);
    const chunk = mount.sandbox.panelChunks.routers;
    assert.equal(chunk.status, "loading");

    // El chunk «aterriza»: el navegador ejecutaría /panels/routers.js aquí.
    // Simulación: montar CLIENT_ROUTERS en el sandbox (define doApplyRouter)
    // y disparar el listener «load» del <script> inyectado.
    runInContext(CLIENT_ROUTERS, mount.sandbox);
    assert.equal(typeof mount.sandbox.doApplyRouter, "function", "el chunk define doApplyRouter");
    mount.headScripts[0].emit("load");

    assert.equal(chunk.status, "loaded", "status loaded tras el load");
    assert.equal(chunk.queue.length, 0, "la cola se vació (flush) al aterrizar el chunk");

    // El callback encolado corrió: doApplyRouter("alpha") pidió el preview al
    // servidor real y el modal de confirmación está abierto.
    await until(() => mount.modalCount === 1, "el modal de preview de apply se abre tras el flush de la cola");
    const buttons = mount.modalButtonTexts();
    assert.ok(buttons.includes("Aplicar router"), `modal con el botón de confirmar (${buttons.join(", ")})`);
    assert.ok(buttons.includes("Cancelar"), "modal con el botón de cancelar");
    assert.deepEqual(mount.posts(), [], "el apply sigue sin escribir: solo preview GET hasta confirmar");
});

test("apply encolado: chunk en error conserva la cola y el siguiente Ctrl+Enter reintenta la inyección (#997)", async () => {
    const mount = await bootWithRouter();
    pressApplyShortcut(mount);
    const chunk = mount.sandbox.panelChunks.routers;
    mount.headScripts[0].emit("error");
    assert.equal(chunk.status, "failed", "status failed tras el error");
    assert.equal(chunk.queue.length, 1, "la cola se conserva para reintentar");

    pressApplyShortcut(mount);
    assert.equal(chunk.status, "loading", "reintento: el chunk vuelve a loading");
    assert.equal(mount.headScripts.length, 2, "se inyecta un segundo <script> (primer intento fallido)");
    assert.equal(chunk.queue.length, 2, "la nueva acción se encola junto a la pendiente");
    assert.deepEqual(mount.posts(), [], "mientras el chunk no carga, nada se escribe en el servidor");
});

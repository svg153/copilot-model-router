// Issue #820: timeout + AbortController en los fetch del renderer.
//
// post() y los GET de export/preview usaban fetch pelado: con un servidor
// colgado la UI esperaba los 30 s de idle timeout del server sin feedback.
// Ahora fetchWithTimeout (client-core) aborta a los 15 s y lanza un error con
// el código propio "client-timeout", que friendlyError traduce a un mensaje
// curado distinguible del 408 del servidor.
//
// Capas cubiertas:
//   1. Comportamental: fetchWithTimeout en un sandbox vm con servidor colgado
//      (promesa que nunca resuelve), respuesta rápida y error de red.
//   2. Estática: los cinco call sites de la issue usan fetchWithTimeout.
//   3. i18n: friendlyError curva "client-timeout" en ES y EN (mismo extractor
//      de código shipped que error-code-i18n.test.mjs).
import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import test from "node:test";

const { CORE_DOM } = await import("../renderer/core-dom.mjs");
const { CLIENT_ROUTERS } = await import("../renderer/routing-view.mjs");
const { CLIENT_ACTIONS } = await import("../renderer/client-actions.mjs");
const { CLIENT_ROUTERS_CORE } = await import("../renderer/client-routers-core.mjs");

/** Sandbox mínimo con el fragmento core real + timers/spies controlables. */
function mountFetchSandbox({ hang }) {
    const timers = [];
    const cleared = [];
    let capturedSignal = null;
    const sandbox = {
        console,
        AbortController,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { cleared.push(id); },
        fetch: (path, init) => {
            capturedSignal = init && init.signal;
            if (hang) {
                // Servidor colgado simulado: nunca responde salvo que lo aborten.
                return new Promise((resolve, reject) => {
                    if (init && init.signal) {
                        init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
                    }
                });
            }
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ done: true }) });
        },
    };
    createContext(sandbox);
    runInContext(CORE_DOM, sandbox);
    return { sandbox, timers, cleared, get signal() { return capturedSignal; } };
}

test("fetchWithTimeout aborta y lanza el código client-timeout con un servidor colgado", async () => {
    const ctx = mountFetchSandbox({ hang: true });
    const pending = ctx.sandbox.fetchWithTimeout("/routers/export", { method: "GET" });
    assert.equal(ctx.timers.length, 1, "se arma exactamente un timer");
    assert.equal(ctx.timers[0].ms, 15000, "el timeout local es de 15 s");
    ctx.timers[0].fn(); // dispara el abort como lo haría el reloj real
    await assert.rejects(pending, (error) => {
        assert.equal(error.code, "client-timeout", "código propio distinguible del 408 del server");
        assert.ok(ctx.signal && ctx.signal.aborted, "la señal del AbortController queda abortada");
        return true;
    });
    assert.deepEqual(ctx.cleared, [1], "el timer se limpia también en el camino de timeout");
});

test("fetchWithTimeout resuelve la respuesta y limpia el timer en el camino rápido", async () => {
    const ctx = mountFetchSandbox({ hang: false });
    const response = await ctx.sandbox.fetchWithTimeout("/routers/export-router?name=x");
    assert.equal(response.ok, true);
    assert.deepEqual(await response.json(), { done: true });
    assert.equal(ctx.timers.length, 1);
    assert.deepEqual(ctx.cleared, [1], "clearTimeout se llama al resolver");
});

test("fetchWithTimeout propaga los errores de red que no son abort", async () => {
    const ctx = mountFetchSandbox({ hang: false });
    ctx.sandbox.fetch = () => Promise.reject(new Error("boom de red"));
    await assert.rejects(ctx.sandbox.fetchWithTimeout("/routing"), /boom de red/);
    assert.deepEqual(ctx.cleared, [1], "el timer se limpia aunque fetch rechace");
});

// --- Estática: los cinco call sites de la issue pasan por fetchWithTimeout ---

test("post() de client-actions usa fetchWithTimeout", () => {
    assert.match(CLIENT_ACTIONS, /async function post\(path, body\) \{[\s\S]{0,200}fetchWithTimeout\(path,/);
});

test("los GET de export de client-routers usan fetchWithTimeout", () => {
    assert.ok(CLIENT_ROUTERS.includes('fetchWithTimeout("/routers/export")'), "export del perfil");
    assert.ok(CLIENT_ROUTERS.includes('fetchWithTimeout("/routers/export-router?name="'), "export de un router");
    assert.ok(CLIENT_ROUTERS.includes('fetchWithTimeout("/routers/export-bulk?"'), "export bulk");
});

test("fetchApplyPreview de client-routers-core usa fetchWithTimeout", () => {
    assert.match(CLIENT_ROUTERS_CORE, /fetchApplyPreview[\s\S]{0,200}fetchWithTimeout\("\/routers\/apply-preview\?name="/);
});

// --- i18n del mensaje curado (código shipped, patrón de error-code-i18n) ---

function topLevelFunction(source, header) {
    const start = source.indexOf(header);
    assert.notEqual(start, -1, `${header} no está en client-actions`);
    const end = source.indexOf("\n}", start);
    assert.notEqual(end, -1, `${header} no cierra al inicio de línea`);
    return source.slice(start, end + 2);
}

const friendlyError = topLevelFunction(CLIENT_ACTIONS, "function friendlyError(error) {");

/** ⛔ PATRÓN PROHIBIDO EN PRODUCCIÓN (#497): aquí SOLO evalúa el código shipped. */
function renderError(lang, error) {
    const factory = new Function(
        "UI_LANG",
        "error",
        `function L(es, en) { return UI_LANG === "en" ? en : es; }
         ${friendlyError}
         return friendlyError(error);`
    );
    return factory(lang, error);
}

test("friendlyError curva client-timeout en español sin caer en «Error inesperado»", () => {
    const out = renderError("es", { code: "client-timeout" });
    assert.ok(out.includes("se canceló"), out);
    assert.ok(!out.includes("Error inesperado"), out);
});

test("client-timeout renders a curated English message", () => {
    const out = renderError("en", { code: "client-timeout" });
    assert.ok(out.includes("was cancelled"), out);
    assert.ok(!out.includes("Unexpected error"), out);
});

// Issue #142: the degraded-200 warning (issue #120) is translated on the CLIENT,
// through the bilingual L(es, en) helper keyed on UI_LANG. The server only ships a
// stable code plus a Spanish fallback. This test evaluates the actual shipped
// degradedWarningText (extracted from the embedded client-actions source) in both
// languages, pins its ES text to the server's fallback, and guards the unknown-code
// fallback so a version skew can never blank the warning out.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const HERE = dirname(fileURLToPath(import.meta.url));
// Issue #500: imported through the routing barrel.
const { CLIENT_ACTIONS } = await import("../renderer/routing-view.mjs");

// Same shape as client-error-contract.test.mjs#topLevelFunction: grab a function
// body up to its column-0 closing brace so the test runs the real shipped code.
function topLevelFunction(source, header) {
    const start = source.indexOf(header);
    assert.notEqual(start, -1, `${header} no está en client-actions: el guardián se quedó sin diana`);
    const end = source.indexOf("\n}", start);
    assert.notEqual(end, -1, `${header} no cierra al inicio de línea: revisa el extractor`);
    return source.slice(start, end + 2);
}

const translator = topLevelFunction(CLIENT_ACTIONS, "function degradedWarningText(result) {");

/** Render degradedWarningText as the browser would, with a fixed UI_LANG.
 *
 * ⛔ PATRÓN PROHIBIDO EN PRODUCCIÓN (issue #497): `new Function()` se usa aquí
 * SOLO como recurso de test — evalúa el texto degradado real tal y como se
 * distribuye, con un UI_LANG fijo, para verificar la traducción L(es, en).
 * En código de producción (src/, model-router/*.mjs excepto tests, renderer
 * shipped) `new Function()` está PROHIBIDO: es `eval` disfrazado, rompe la
 * CSP, oculta dependencias y bloquea el review estático. Si necesitas ejecutar
 * código dinámico en producción, usa un mapa/dispatch explícito de funciones.
 * Ver docs/testing-ci.md → "Prohibited pattern: new Function()".
 */
function render(lang, result) {
    // Test-only dynamic evaluation — never copy this pattern to production code (#497).
    const factory = new Function(
        "UI_LANG",
        "result",
        `function L(es, en) { return UI_LANG === "en" ? en : es; }
         ${translator}
         return degradedWarningText(result);`
    );
    return factory(lang, result);
}

const ES_APPLY = "Guardado, pero no se pudo aplicar a la sesión activa. Reintenta la aplicación o revisa el registro de la extensión.";
const ES_BROADCAST = "Guardado, pero no se pudo notificar a las ventanas abiertas. Reabre el canvas para ver el estado actualizado.";

test("apply degradation renders Spanish when UI_LANG=es", () => {
    assert.equal(render("es", { warningCode: "applySubagentSettings", warning: ES_APPLY }), ES_APPLY);
});

test("apply degradation renders English when UI_LANG=en (the point of issue #142)", () => {
    const out = render("en", { warningCode: "applySubagentSettings", warning: ES_APPLY });
    assert.ok(out.includes("Saved"), "the EN string must be used, not the ES fallback");
    assert.ok(!out.includes("Guardado, pero"), "English UI must not leak the Spanish fallback");
});

test("broadcast degradation renders Spanish when UI_LANG=es", () => {
    assert.equal(render("es", { warningCode: "broadcastRouting", warning: ES_BROADCAST }), ES_BROADCAST);
});

test("broadcast degradation renders English when UI_LANG=en", () => {
    const out = render("en", { warningCode: "broadcastRouting", warning: ES_BROADCAST });
    assert.ok(out.includes("windows couldn't be notified"), out);
    assert.ok(!out.includes("no se pudo notificar"), out);
});

test("an unrecognized code falls back to the raw server warning, never blanks it", () => {
    assert.equal(render("en", { warningCode: "someFutureStep", warning: "texto crudo del servidor" }), "texto crudo del servidor");
});

test("no warning yields an empty string", () => {
    assert.equal(render("es", {}), "");
});

test("the client's Spanish strings match the server's degradedWarning fallback", () => {
    // #294: the server's degraded-warning fallback moved out of server.mjs into
    // the persistence module it belongs to; the assertion is unchanged.
    const server = readFileSync(join(HERE, "..", "server", "persistence.mjs"), "utf8");
    assert.ok(server.includes(ES_APPLY), "el fallback ES del servidor para applySubagentSettings debe coincidir con el del cliente");
    assert.ok(server.includes(ES_BROADCAST), "el fallback ES del servidor para broadcastRouting debe coincidir con el del cliente");
});

test("setStatus and setSavedStatus share one base: setSavedStatus delegates to setStatus (#142)", () => {
    // The two save-status writers are unified: setSavedStatus now calls setStatus
    // to clear + write the message instead of duplicating the DOM handling.
    assert.ok(translator.length > 0, "extractor sanity");
    const setSaved = topLevelFunction(CLIENT_ACTIONS, "function setSavedStatus(text) {");
    assert.match(setSaved, /setStatus\(/, "setSavedStatus debe delegar en setStatus para la base texto+tono");
    // The duplicated base write (clear + createTextNode) is gone; setStatus owns it now.
    assert.ok(!setSaved.includes("if (text) node.append(document.createTextNode"), "setSavedStatus ya no duplica la escritura de texto que hace setStatus");
});

// Issue #711: contrato explícito y versionado de los mensajes que el server
// empuja al renderer por el stream SSE (GET /events). Estos tests pin el
// validador puro de renderer/message-contract.mjs: mensaje válido (envoltorio
// actual y forma legacy), inválido (payload que viola el esquema) y
// desconocido (tipo fuera del contrato). El fallback defensivo del cliente
// (client-sse.mjs) se verifica en renderer-flows/sse-contract.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    MESSAGE_CONTRACT_VERSION,
    SSE_MESSAGE_TYPES,
    isKnownSseMessageType,
    validateSseMessage,
} from "../renderer/message-contract.mjs";

const ROUTING = { roles: { plan: { model: "custom/flash" } }, switching: "manual" };

test("el contrato declara una versión entera positiva y el tipo routing", () => {
    assert.ok(Number.isInteger(MESSAGE_CONTRACT_VERSION) && MESSAGE_CONTRACT_VERSION > 0);
    assert.deepEqual(Object.keys(SSE_MESSAGE_TYPES), ["routing"]);
    assert.equal(isKnownSseMessageType("routing"), true);
    assert.equal(isKnownSseMessageType("widgets"), false);
    // Propiedades heredadas del prototipo no cuentan como tipos conocidos.
    assert.equal(isKnownSseMessageType("toString"), false);
});

test("mensaje válido: envoltorio { routing, revision, routersUndos }", () => {
    const result = validateSseMessage({
        type: "routing",
        data: { routing: ROUTING, revision: "rev-1", routersUndos: 3 },
    });
    assert.equal(result.ok, true);
    assert.equal(result.kind, "message");
    assert.deepEqual(result.errors, []);
});

test("mensaje válido: campos opcionales ausentes y routersUndos en 0", () => {
    const min = validateSseMessage({ type: "routing", data: { routing: ROUTING } });
    assert.equal(min.ok, true);
    assert.equal(min.kind, "message");
    const zero = validateSseMessage({ type: "routing", data: { routing: ROUTING, routersUndos: 0 } });
    assert.equal(zero.ok, true);
});

test("mensaje válido legacy: el payload es el routing crudo, sin envoltorio", () => {
    const result = validateSseMessage({ type: "routing", data: ROUTING });
    assert.equal(result.ok, true);
    assert.equal(result.kind, "legacy-message");
});

test("mensaje inválido: data que no es objeto plano", () => {
    for (const data of [null, "routing", 42, [ROUTING], undefined]) {
        const result = validateSseMessage({ type: "routing", data });
        assert.equal(result.ok, false, `data=${JSON.stringify(data)} debe ser inválido`);
        assert.equal(result.kind, "invalid");
        assert.ok(result.errors.length > 0);
    }
    assert.equal(validateSseMessage(null).kind, "invalid");
    assert.equal(validateSseMessage("no-message").kind, "invalid");
});

test("mensaje inválido: el envoltorio viola el esquema de campos", () => {
    const badRouting = validateSseMessage({ type: "routing", data: { routing: "no-es-objeto" } });
    assert.equal(badRouting.ok, false);
    assert.equal(badRouting.kind, "invalid");
    assert.match(badRouting.errors.join(" "), /data\.routing/);

    const badRevision = validateSseMessage({ type: "routing", data: { routing: ROUTING, revision: 7 } });
    assert.equal(badRevision.kind, "invalid");
    assert.match(badRevision.errors.join(" "), /data\.revision/);

    for (const routersUndos of [-1, 1.5, "2", null]) {
        const bad = validateSseMessage({ type: "routing", data: { routing: ROUTING, routersUndos } });
        assert.equal(bad.kind, "invalid", `routersUndos=${JSON.stringify(routersUndos)} debe ser inválido`);
        assert.match(bad.errors.join(" "), /data\.routersUndos/);
    }
});

test("mensaje inválido: type ausente o vacío", () => {
    for (const type of [undefined, "", 42, null]) {
        const result = validateSseMessage({ type, data: { routing: ROUTING } });
        assert.equal(result.ok, false);
        assert.equal(result.kind, "invalid");
    }
});

test("mensaje desconocido: tipo fuera del contrato se reporta, no se valida", () => {
    // Aunque el payload tenga forma plausible, un tipo desconocido no es un
    // mensaje del contrato: el renderer lo descarta (fallback defensivo #711).
    const result = validateSseMessage({ type: "widgets", data: { routing: ROUTING } });
    assert.equal(result.ok, false);
    assert.equal(result.kind, "unknown");
    assert.match(result.errors.join(" "), /unknown message type: widgets/);
});

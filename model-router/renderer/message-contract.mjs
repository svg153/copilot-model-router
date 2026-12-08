// Issue #711: explicit, versioned contract for the messages the loopback
// server pushes to the renderer canvas.
//
// There is no postMessage/webview channel in this extension: the renderer is
// an HTML canvas served over HTTP and the server→renderer message channel is
// the SSE stream at GET /events, read by the client with fetch() +
// ReadableStream (renderer/client-sse.mjs, issue #467). Every frame carries an
// `event:` type and a JSON `data:` payload; this module is the single source
// of truth for those message shapes, and renderer/client-sse.mjs implements
// the same rules defensively (unknown types and malformed payloads are
// discarded without touching the live state).
//
// Contract v1 — message types (server → renderer):
//
//   "routing"  emitted by server/sse.mjs broadcastRouting() after every
//              persisted mutation. Two accepted payload forms:
//
//              wrapper (current):
//                {
//                  routing:      object    REQUIRED — the full routing config
//                  revision?:    string    — routing.json revision id ("" when
//                                            unknown to the broadcaster)
//                  routersUndos?: integer >= 0 — routers undo-stack depth
//                                            (issue #181; omitted when the
//                                            value is not finite)
//                }
//
//              legacy (pre-wrapper frames, still accepted by the client so an
//              older server never breaks a newer canvas):
//                the routing config object itself, i.e. `data` without a
//                `routing` key. The client unwraps `data.routing ?? data`.
//
// Frame-level constructs that are NOT messages and are always ignored by the
// client: comment frames (lines starting with ':', the #163 heartbeat) and the
// `retry:` reconnect hint (the client owns its backoff, issue #177/#467).
//
// Defensive fallback (renderer side, issue #711): a frame whose `event:` type
// is not in SSE_MESSAGE_TYPES is dropped; a "routing" frame whose JSON cannot
// be parsed, or whose payload is not a plain object, is dropped as well. The
// current state, savedRouting and routingRevision are never mutated by an
// unknown or invalid message.
//
// This module is pure ESM (no DOM, no server imports) so node:test can pin the
// contract and the server/client can evolve against it. It is intentionally
// NOT embedded in the canvas script (the embedded client is one String.raw
// block with no imports); client-sse.mjs mirrors the rules inline.

/** Schema version. Bump when a message type or field changes shape. */
export const MESSAGE_CONTRACT_VERSION = 1;

/** Message types the renderer knows how to handle (contract v1). */
export const SSE_MESSAGE_TYPES = Object.freeze({
    routing: Object.freeze({
        description: "Full routing state push after a persisted mutation.",
        payload: Object.freeze({
            routing: Object.freeze({ type: "object", required: true }),
            revision: Object.freeze({ type: "string", required: false }),
            routersUndos: Object.freeze({ type: "integer", minimum: 0, required: false }),
        }),
        legacyPayload: Object.freeze({
            description: "Bare routing config object (no `routing` key); accepted for backward compatibility.",
        }),
    }),
});

/** True when `type` is a message type defined by the contract. */
export function isKnownSseMessageType(type) {
    return Object.prototype.hasOwnProperty.call(SSE_MESSAGE_TYPES, type);
}

function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate one server→renderer message against the contract.
 *
 * @param {{ type?: unknown, data?: unknown }} message frame already parsed by
 *   the SSE reader (event type + JSON.parse'd data).
 * @returns {{ ok: boolean, kind: "message" | "legacy-message" | "unknown" | "invalid", errors: string[] }}
 *   kind "message" = current wrapper form, "legacy-message" = pre-wrapper form,
 *   "unknown" = event type outside the contract (renderer must ignore it),
 *   "invalid" = known type but the payload violates the schema.
 */
export function validateSseMessage(message) {
    const errors = [];
    if (!isPlainObject(message)) {
        return { ok: false, kind: "invalid", errors: ["message must be an object"] };
    }
    const { type, data } = message;
    if (typeof type !== "string" || type.length === 0) {
        return { ok: false, kind: "invalid", errors: ["message.type must be a non-empty string"] };
    }
    if (!isKnownSseMessageType(type)) {
        return { ok: false, kind: "unknown", errors: [`unknown message type: ${type}`] };
    }
    if (!isPlainObject(data)) {
        return { ok: false, kind: "invalid", errors: ["message.data must be a plain object"] };
    }
    if (type === "routing") {
        if (!("routing" in data)) {
            // Legacy form: the payload IS the routing config object.
            return { ok: true, kind: "legacy-message", errors };
        }
        if (!isPlainObject(data.routing)) {
            errors.push("data.routing must be a plain object");
        }
        if ("revision" in data && typeof data.revision !== "string") {
            errors.push("data.revision must be a string");
        }
        if ("routersUndos" in data && !(Number.isInteger(data.routersUndos) && data.routersUndos >= 0)) {
            errors.push("data.routersUndos must be an integer >= 0");
        }
        return errors.length === 0
            ? { ok: true, kind: "message", errors }
            : { ok: false, kind: "invalid", errors };
    }
    return { ok: true, kind: "message", errors };
}

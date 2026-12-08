// Shared error class for user-facing validation failures.
// Imported by constants (via assertValidModelPins) and by routers (normalizeRouterDoc).

/**
 * Issue #108: a user-facing, closed-set error. The HTTP API (server.mjs) only
 * echoes these messages to the canvas; any other error is unexpected and gets
 * a generic 500 instead, with its detail logged to the extension channel.
 * Never put secrets, filesystem paths or third-party SDK text in one.
 */
export class ClientError extends Error {
    /**
     * @param {string} message - safe-to-echo user-facing text (no paths or secrets).
     * @param {string} [code] - issue #666: stable machine-readable code (closed set,
     * kebab-case). The server ships `{ error, code }`; the canvas maps known codes to
     * localized text (L(es, en)) so the raw message language never leaks into the UI.
     * Unknown codes fall back to the raw text, so a version skew cannot blank errors.
     */
    constructor(message, code) {
        super(message);
        this.name = "ClientError";
        if (code) this.code = code;
    }
}

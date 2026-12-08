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
     * @param {{ index: number, name: string | null, ok: boolean, code?: string,
     * error?: string }[]} [items] - issue #750: optional per-item validation report
     * for bulk imports (`bulk-router-profile-invalid-items`); every entry is curated
     * server text, never a raw user payload.
     */
    constructor(message, code, items) {
        super(message);
        this.name = "ClientError";
        if (code) this.code = code;
        if (items) this.items = items;
    }
}

// Issue #842: shared curated error replies extracted verbatim from the
// routes.mjs catch blocks. Behavior is byte-identical to the inline code this
// replaces: a ClientError becomes a 400 carrying the stable code (issue #666)
// and, for bulk-import validation failures (issue #750), the per-item
// `items` array; anything else is logged machine-local (#108) and answered
// with the sanitized generic 500 plus its stable code (issue #688).

import { ClientError } from "../../routing.mjs";
import {
    GENERIC_INTERNAL_ERROR,
    sendJson,
} from "../http.mjs";

/**
 * Curated 400 for a ClientError (stable code + optional bulk `items`).
 * Returns true when the error was a ClientError; otherwise logs the failure
 * (issue #108) and sends the generic 500 (issues #688).
 */
export function sendCuratedError(res, error, reportUnexpected) {
    if (error instanceof ClientError) {
        const payload = error.code ? { error: error.message, code: error.code } : { error: error.message };
        if (Array.isArray(error.items)) payload.items = error.items;
        sendJson(res, 400, payload);
        return true;
    }
    reportUnexpected(error);
    sendJson(res, 500, { error: GENERIC_INTERNAL_ERROR, code: "internal-error" });
    return false;
}

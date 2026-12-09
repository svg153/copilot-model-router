// Issue #842: routing domain routes extracted verbatim from routes.mjs —
// GET /routing, GET /defaults and the POST /routing | /reset | /undo writers
// (optimistic concurrency under the #523 cross-process lock). Returns true
// when the request was handled.

import {
    defaultsRouting,
    loadRouting,
    resetRouting,
    routingRevision,
    saveRouting,
    undoRouting,
    withRoutingLock,
} from "../../routing.mjs";
// Issue #710: resolve the catalog OUTSIDE the routing lock's critical section
// so a slow extension catalog loader can never block concurrent writers.
import { detectedCatalog } from "../../routing/defaults.mjs";
import {
    REVISION_CONFLICT_ERROR,
    readBody,
    sendJson,
} from "../http.mjs";
import { sendCuratedError } from "./reply.mjs";

export function createRoutingRoutes({ notifyAfterPersist, routingHistory, reportUnexpected }) {
    return async function routingRoutes(req, res, url) {
        if (req.method === "GET" && url.pathname === "/routing") {
            sendJson(res, 200, { routing: await loadRouting(), revision: await routingRevision() });
            return true;
        }

        if (req.method === "GET" && url.pathname === "/defaults") {
            sendJson(res, 200, { routing: await defaultsRouting() });
            return true;
        }

        if (
            req.method === "POST" &&
            (url.pathname === "/routing" || url.pathname === "/reset" || url.pathname === "/undo")
        ) {
            try {
                const body = url.pathname === "/undo" ? {} : await readBody(req);
                // Optimistic concurrency: a canvas that knew the file when it
                // opened sends that fingerprint back. If the disk moved on
                // (another window saved), refuse instead of overwriting blind.
                // Issue #523: the whole read-then-write window — revision check plus
                // write — now runs inside withRoutingLock, an atomic cross-process
                // lock file (persistence/routing-lock.mjs). Every canvas instance
                // shares the artifacts directory, so the lock serialises the window
                // across processes and the 412 becomes reliable cross-process, not
                // just the best-effort it was under the #182 in-process mutex. The
                // HTTP contract (412 body, no-store headers) is unchanged.
                let replied = false;
                let routing;
                // Issue #710: resolve the catalog once, outside the critical
                // section, and hand it to every routing call under the lock.
                // The catalog only feeds pin validation and healing normalisation;
                // a stale snapshot cannot corrupt the write, and the previous
                // behaviour (resolve inside the lock) blocked concurrent writers
                // on the extension's catalog loader.
                const catalog = await detectedCatalog();
                await withRoutingLock(async () => {
                    const baseRevision = typeof body?.baseRevision === "string" ? body.baseRevision : "";
                    if (baseRevision) {
                        const current = await routingRevision();
                        if (current !== baseRevision) {
                            // Issue #537: the withRoutingLock window (#523/#534) makes
                            // this verdict reliable cross-process, so the message drops
                            // the old "best-effort" caveat and asks the client to
                            // reload and retry. No internals, same HTTP contract.
                            // Issue #682: same stable code as the #666 400 bodies so
                            // the renderer's errorCodeDetail can localize this message.
                            // Issue #688: neutral wire text, localized by the code.
                            // Issue #703: same shared constant as the /routers/* 412s.
                            sendJson(res, 412, {
                                error: REVISION_CONFLICT_ERROR,
                                code: "revision-conflict",
                                conflict: true,
                                routing: await loadRouting(catalog),
                                revision: current,
                            });
                            replied = true;
                            return;
                        }
                    }
                    if (url.pathname === "/undo") {
                        routing = await undoRouting(catalog);
                    } else if (url.pathname === "/reset") {
                        routing = await resetRouting(catalog);
                    } else {
                        const { baseRevision: _base, ...patch } = body;
                        routing = await saveRouting(patch, catalog);
                    }
                });
                if (replied) return true;
                // Issue #120: the write already landed on disk. Compute the new
                // revision, then run the notification steps; a subagent-settings
                // or broadcast failure degrades to a 200 that still carries the
                // fresh revision, so the canvas never retries against a stale one.
                const revision = await routingRevision();
                const { applied, warning, warningCode } = await notifyAfterPersist({ endpoint: url.pathname, routing, revision });
                const payload = { routing, revision, applied };
                if (warning) {
                    payload.warning = warning;
                    if (warningCode) payload.warningCode = warningCode;
                }
                sendJson(res, 200, payload);
                // Issue #786: routing.json changed — append the mutation to the
                // append-only history (metrics stay routers-scoped, per spec).
                routingHistory.append({
                    event: url.pathname === "/undo" ? "routing-undo"
                        : url.pathname === "/reset" ? "routing-reset"
                        : "routing-save",
                });
            } catch (error) {
                // Issue #108/#666/#688 via the shared curated-error helper.
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        return false;
    };
}

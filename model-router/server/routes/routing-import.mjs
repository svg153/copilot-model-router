// Issue #916: POST /routing/import — routing.json import with a dry-run
// preview and full validation. Dry-run is the DEFAULT: the endpoint answers
// with the validated diff and persists nothing. Applying requires BOTH
// `dryRun: false` and `confirm: true`, runs inside the #523 cross-process
// lock with the same optimistic-concurrency 412 contract as POST /routing,
// and lands the document verbatim via writeRoutingDocument (no merge).

import {
    loadRouting,
    routingRevision,
    writeRoutingDocument,
    withRoutingLock,
} from "../../routing.mjs";
// Issue #710: resolve the catalog OUTSIDE the routing lock's critical section.
import { detectedCatalog } from "../../routing/defaults.mjs";
import {
    REVISION_CONFLICT_ERROR,
    readBody,
    sendJson,
} from "../http.mjs";
import { sendCuratedError } from "./reply.mjs";
import { planRoutingImport } from "../routing-import.mjs";

export function createRoutingImportRoutes({ notifyAfterPersist, routingHistory, reportUnexpected }) {
    return async function routingImportRoutes(req, res, url) {
        if (req.method !== "POST" || url.pathname !== "/routing/import") return false;
        try {
            const body = await readBody(req);
            const catalog = await detectedCatalog();
            // Dry-run by default; apply only with the explicit double opt-in.
            const wantsApply = body?.dryRun === false && body?.confirm === true;
            if (!wantsApply) {
                const current = await loadRouting(catalog);
                const { preview } = planRoutingImport({ body, current, catalog });
                sendJson(res, 200, {
                    dryRun: true,
                    preview,
                    revision: await routingRevision(),
                });
                return true;
            }
            let replied = false;
            let routing;
            await withRoutingLock(async () => {
                const baseRevision = typeof body?.baseRevision === "string" ? body.baseRevision : "";
                if (baseRevision) {
                    const current = await routingRevision();
                    if (current !== baseRevision) {
                        // Same 412 contract as POST /routing (#537/#682/#703).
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
                // Re-validate INSIDE the lock against the same catalog snapshot:
                // the dry-run verdict can be stale by the time the apply lands.
                const { document } = planRoutingImport({ body, current: await loadRouting(catalog), catalog });
                routing = await writeRoutingDocument(
                    /** @type {import("../../routing/types.mjs").RoutingConfig} */ (document),
                    catalog
                );
            });
            if (replied) return true;
            const revision = await routingRevision();
            const { applied, warning, warningCode } = await notifyAfterPersist({ endpoint: url.pathname, routing, revision });
            const payload = { routing, revision, applied, dryRun: false };
            if (warning) {
                payload.warning = warning;
                if (warningCode) payload.warningCode = warningCode;
            }
            sendJson(res, 200, payload);
            routingHistory.append({ event: "routing-import" });
        } catch (error) {
            sendCuratedError(res, error, reportUnexpected);
        }
        return true;
    };
}

// Issue #842: routers mutation routes (POST /routers/*) extracted verbatim
// from routes.mjs — save/delete/undo plus the profile imports (#642/#736/
// #750) and the apply path (#637/#523/#710), with the #786 history/metrics
// recording. POSTs are already token-guarded by the shared guards. Returns
// true when the request was handled.

import {
    applyProviderKillSwitch,
    applyRouterPatch,
    deleteRouter,
    isSafeRouterName,
    loadRouters,
    routingRevision,
    routersRevision,
    saveRouter,
    saveRouting,
    undoRouters,
    withRoutingLock,
} from "../../routing.mjs";
// Issue #710: resolve the catalog OUTSIDE the routing lock's critical section
// so a slow extension catalog loader can never block concurrent writers. Same
// module instance profiles.mjs uses, so setDefaultCatalogLoader state is shared.
import { detectedCatalog } from "../../routing/defaults.mjs";
import { importRoutingProfile, importRouterProfile, importBulkRouterProfiles } from "../profiles.mjs";
import {
    REVISION_CONFLICT_ERROR,
    readBody,
    sendJson,
} from "../http.mjs";
import { sendCuratedError } from "./reply.mjs";

export function createRoutersRoutes({ fetchCatalog, notifyAfterPersist, broadcastRoutersDepth, routingHistory, reportUnexpected }) {
    return async function routersRoutes(req, res, url) {
        // Routers endpoints (issue #68). POSTs are already token-guarded by
        // the shared guard; save/delete/undo carry the same optimistic
        // concurrency as routing.json, via routersRevision.
        if (req.method !== "POST" || !url.pathname.startsWith("/routers/")) return false;
        // Issue #786: the router an apply resolved to, so the catch below can
        // count an applyFail against the right bucket. "" until resolved.
        let appliedRouterName = "";
        try {
            const body = await readBody(req);
            let result;
            if (url.pathname === "/routers/save") {
                result = await saveRouter(body, { baseRevision: body.baseRevision, originalName: body.originalName });
            } else if (url.pathname === "/routers/delete") {
                result = await deleteRouter(body?.name, { baseRevision: body.baseRevision });
            } else if (url.pathname === "/routers/undo") {
                result = await undoRouters();
            } else if (url.pathname === "/routers/history/restore") {
                // Issue #915: the «Historial» panel's restore button. The
                // decision log itself is append-only (#898), so a restore
                // walks the undo snapshot stack like /routers/undo — but the
                // panel may send the baseRevision it rendered from; when
                // another window already saved, the restore is refused with
                // the same curated 412 manifest as every other routers writer
                // instead of clobbering the newer state.
                const wantedRevision = typeof body?.baseRevision === "string" ? body.baseRevision.trim() : "";
                if (wantedRevision !== "" && wantedRevision !== await routersRevision()) {
                    const conflict = /** @type {any} */ (new Error("revision-conflict"));
                    conflict.status = 412;
                    conflict.revision = await routersRevision();
                    conflict.routers = await loadRouters();
                    throw conflict;
                }
                result = await undoRouters();
            } else if (url.pathname === "/routers/import") {
                // Issue #642: import a portable profile. routing.json is replaced
                // under the cross-process lock (412 on revision conflict, same as
                // /routing) and every router lands behind a single undo snapshot,
                // so the whole import reverts in one /routers/undo step.
                result = await importRoutingProfile(body, { baseRevision: body?.baseRevision });
                const { applied, warning, warningCode } = await notifyAfterPersist({ endpoint: url.pathname, routing: result.routing, revision: result.revision });
                result = { ...result, applied };
                if (warning) {
                    result.warning = warning;
                    if (warningCode) result.warningCode = warningCode;
                }
            } else if (url.pathname === "/routers/import-router") {
                // Issue #736: import a single-router profile (strict field
                // whitelist + pin validation against the live catalog). The
                // write lands through saveRouter: one undo snapshot and a 412
                // on a stale baseRevision. routing.json is untouched, so no
                // notifyAfterPersist here — the depth broadcast below syncs
                // other tabs like every other routers mutation.
                result = await importRouterProfile(body, { baseRevision: body?.baseRevision });
            } else if (url.pathname === "/routers/import-bulk") {
                // Issue #750: import a bulk profile of several routers. Every
                // item is validated BEFORE any write (all-or-nothing on
                // validation); a failed item surfaces a 400 carrying `items`
                // with per-item machine codes. Writes chain through saveRouter,
                // so baseRevision still surfaces 412 and routing.json is
                // untouched (no notifyAfterPersist here).
                result = await importBulkRouterProfiles(body, { baseRevision: body?.baseRevision });
            } else if (url.pathname === "/routers/apply") {
                const all = await loadRouters();
                const wanted = typeof body?.name === "string" ? body.name.trim() : "";
                const router = wanted ? all.find((r) => r.name === wanted) : all[0];
                if (!router) {
                    // Issue #690 + #688: never echo raw user input; the name is
                    // only included when it passes isSafeRouterName (shape +
                    // reserved list). Neutral wire text + stable code; the canvas
                    // localizes via errorCodeDetail.
                    sendJson(
                        res,
                        400,
                        wanted
                            ? {
                                error: isSafeRouterName(wanted)
                                    ? `The router «${wanted}» does not exist.`
                                    : "Router not found.",
                                code: "router-not-found",
                            }
                            : { error: "There are no routers to apply.", code: "no-routers-to-apply" },
                    );
                    return true;
                }
                // Issue #786: from here on any throw counts as an applyFail
                // against this router (the not-found 400 above returns first).
                appliedRouterName = router.name;
                const catalog = applyProviderKillSwitch(await fetchCatalog({ refresh: true }));
                // applyRouterPatch also accepts a bare provider array (legacy
                // loader shape); the JSDoc union keeps tsc happy either way.
                const providers = /** @type {any} */ (catalog?.providers ?? catalog);
                const { patch, unresolved, matched } = applyRouterPatch(router, providers);
                // Issue #637 / #523: apply writes routing.json under the same
                // cross-process lock as POST /routing, with the read-modify-write
                // inside the critical section: saveRouting re-reads routing.json
                // once the lock is held and merges the patch on top
                // (last-write-wins within the lock), so a concurrent save can no
                // longer lose this write silently. The apply contract is
                // unchanged — it applies the patch and never answers 412 for
                // conflicts; a lock timeout surfaces as the curated ClientError
                // 400 like every other writer.
                // Issue #710: the catalog is resolved BEFORE the lock is
                // acquired — it feeds saveRouting's pin validation and the
                // healed read inside the critical section, and resolving it
                // there would hold the cross-process lock on the extension's
                // catalog loader (real I/O). Lock order is unchanged.
                const saveCatalog = await detectedCatalog();
                const routing = await withRoutingLock(() => saveRouting(patch, saveCatalog));
                const revision = await routingRevision();
                // Issue #120: routing.json already changed, so a subagent-settings
                // or broadcast failure degrades to a 200 carrying the new revision.
                const { applied, warning, warningCode } = await notifyAfterPersist({ endpoint: url.pathname, routing, revision });
                result = { routing, revision, applied, unresolved, matched };
                if (warning) {
                    result.warning = warning;
                    if (warningCode) result.warningCode = warningCode;
                }
            } else {
                sendJson(res, 404, { error: "not found", code: "not-found" });
                return true;
            }
            // Issue #181: save/rename/delete/undo already carry the new depth in
            // `result.undos`; push it over SSE so other tabs sync their undo chip.
            // /routers/apply and /routers/import changed routing.json and already
            // broadcast it through notifyAfterPersist, so they are skipped here to
            // avoid a duplicate frame.
            if (url.pathname !== "/routers/apply" && url.pathname !== "/routers/import") {
                await broadcastRoutersDepth(result?.undos);
            }
            // Issue #786: the write landed — append it to the routing history
            // (append-only, rotated) and record the per-router metrics. Only
            // successful mutations reach here; failures are counted in the
            // catch below (applyFail) and never appended to the history.
            if (url.pathname === "/routers/save") {
                routingHistory.append({ event: "router-save", router: typeof body?.name === "string" ? body.name : "" });
            } else if (url.pathname === "/routers/delete") {
                routingHistory.append({ event: "router-delete", router: typeof body?.name === "string" ? body.name : "" });
                // Issue #798: the router is gone — prune its metrics bucket
                // so the per-router map cannot retain deleted names.
                routingHistory.forget(typeof body?.name === "string" ? body.name : "");
            } else if (url.pathname === "/routers/undo") {
                routingHistory.append({ event: "router-undo" });
                // Undo restores the whole folder: totals-only counter.
                routingHistory.record("undoOk");
            } else if (url.pathname === "/routers/history/restore") {
                // Issue #915: a restore is a whole-folder undo through a
                // guarded door — same counters as /routers/undo, plus its own
                // log entry so the «Historial» panel can tell them apart.
                routingHistory.append({ event: "router-restore" });
                routingHistory.record("undoOk");
            } else if (url.pathname === "/routers/import") {
                routingHistory.append({ event: "router-import" });
                for (const imported of result?.routers ?? []) {
                    routingHistory.record("importOk", imported?.name ?? "");
                }
            } else if (url.pathname === "/routers/import-router") {
                routingHistory.append({ event: "router-import-router" });
                routingHistory.record("importOk", result?.router?.name ?? "");
            } else if (url.pathname === "/routers/import-bulk") {
                routingHistory.append({ event: "router-import-bulk" });
                for (const item of result?.results ?? []) {
                    routingHistory.record("importOk", item?.name ?? "");
                }
            } else if (url.pathname === "/routers/apply") {
                routingHistory.append({ event: "router-apply", router: appliedRouterName });
                routingHistory.record("applyOk", appliedRouterName);
            }
            sendJson(res, 200, result);
        } catch (error) {
            // Issue #786: an apply that threw after resolving its router is an
            // applyFail for that router; nothing is appended to the history
            // because routing.json never changed.
            if (url.pathname === "/routers/apply" && appliedRouterName) {
                routingHistory.record("applyFail", appliedRouterName);
            }
            if (error && typeof error === "object" && error.status === 412) {
                // Issue #682: ship the stable code too, same as the #666 400
                // bodies, so the canvas maps "revision-conflict" to localized text.
                // Issue #703: the wire text is the fixed neutral constant — never
                // the raw error message — so no language-specific text (e.g. the
                // persistence layer's historical Spanish message) leaks here.
                sendJson(res, 412, {
                    error: REVISION_CONFLICT_ERROR,
                    code: "revision-conflict",
                    conflict: true,
                    routers: error.routers ?? [],
                    revision: error.revision ?? "",
                });
                return true;
            }
            // Issue #108/#666/#688/#750 via the shared curated-error helper
            // (it also ships the bulk-import `items` array when present).
            sendCuratedError(res, error, reportUnexpected);
        }
        return true;
    };
}

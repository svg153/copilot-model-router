// Issue #842: routers read routes (GET) extracted verbatim from routes.mjs —
// the listing, the token-guarded metrics snapshot (#786), the portable
// profile exports (#642/#736/#750) and the read-only apply preview (#772).
// Returns true when the request was handled.

import {
    ClientError,
    applyProviderKillSwitch,
    checkRouterDrift,
    isSafeRouterName,
    loadRouting,
    loadRouters,
    routersRevision,
    routersUndoDepth,
    simulateRouteDecision,
} from "../../routing.mjs";
// Issue #710: same module instance profiles.mjs uses, so the catalog loader
// state (setDefaultCatalogLoader) is shared.
import { detectedCatalog } from "../../routing/defaults.mjs";
// Issue #772: pure dry-run of POST /routers/apply (no I/O, nothing persisted).
import { buildApplyPreview } from "../apply-preview.mjs";
import { exportRoutingProfile, exportRouterProfile, exportBulkRouterProfiles } from "../profiles.mjs";
// Issue #891: offline JSON export of the failover trail + bounded history.
import { buildFailoverExport } from "../failover-export.mjs";
import {
    sendJson,
    tokenMatches,
} from "../http.mjs";
import { sendCuratedError } from "./reply.mjs";

// Issue #915: bounds for the `?limit` parameter of GET /routers/history. The
// store itself is bounded too (persistence cap), so `limit` only curates the
// window the «Historial» panel renders; same curated-error contract as
// /failover/export (#891).
const ROUTERS_HISTORY_DEFAULT_LIMIT = 20;
const ROUTERS_HISTORY_MAX_LIMIT = 200;

export function createRoutersReadRoutes({ entry, fetchCatalog, routingHistory, reportUnexpected }) {
    return async function routersReadRoutes(req, res, url) {
        if (req.method !== "GET") return false;

        if (url.pathname === "/routers/export") {
            // Issue #642: portable profile export — routing config + router
            // definitions, sanitized so no secret ever leaves the machine.
            sendJson(res, 200, await exportRoutingProfile());
            return true;
        }

        if (url.pathname === "/routers/export-router") {
            // Issue #736: export a single router as a portable JSON profile —
            // strict field whitelist, sanitized so no secret ever leaves the
            // machine. Unknown or missing routers are curated 400s, never 500s.
            const wanted = url.searchParams.get("name") ?? "";
            try {
                sendJson(res, 200, await exportRouterProfile(wanted));
            } catch (error) {
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        if (url.pathname === "/routers/export-bulk") {
            // Issue #750: export the selected routers as one portable bulk JSON
            // profile — same strict whitelist, sanitized so no secret ever leaves
            // the machine. Unknown/missing routers and empty selections are
            // curated 400s, never 500s.
            const wanted = url.searchParams.getAll("name");
            try {
                sendJson(res, 200, await exportBulkRouterProfiles(wanted));
            } catch (error) {
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        if (url.pathname === "/failover/export") {
            // Issue #891: offline JSON export of the last failover trail +
            // bounded trail/routing history. Token-guarded like /routers/metrics
            // (a missing/invalid X-Router-Token is a 401), no-store via sendJson
            // (#107), curated ClientErrors for a bad limit / oversized payload,
            // and every field already sanitized by failover-trail.mjs and the
            // history store — no raw provider text, no secrets.
            if (!tokenMatches(req.headers["x-router-token"], entry.token)) {
                sendJson(res, 401, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
                return true;
            }
            try {
                sendJson(res, 200, buildFailoverExport({ limit: url.searchParams.get("limit"), routingHistory }));
            } catch (error) {
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        if (url.pathname === "/routers") {
            // `undos` is the depth of the snapshot stack: how many times /routers/undo
            // can still walk the history back (issue #166).
            sendJson(res, 200, {
                routers: await loadRouters(),
                revision: await routersRevision(),
                undos: await routersUndoDepth(),
            });
            return true;
        }

        if (url.pathname === "/routers/drift") {
            // Issue #878: opt-in stale model-id detection. Reads the saved
            // routers and the live catalog, TTL-cached (ROUTER_DRIFT_TTL_MS),
            // so polling this endpoint never becomes a per-request catalog
            // dependency. `?force=1` bypasses the cache. The routerDecide hot
            // path never calls this.
            const force = url.searchParams.get("force") === "1";
            try {
                sendJson(res, 200, await checkRouterDrift({ force }));
            } catch (error) {
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        if (url.pathname === "/routers/metrics") {
            // Issue #786: read-only snapshot of the append-only routing history
            // and the in-memory per-router metrics. Unlike the other token-free
            // GETs (/routing, /routers, …) this one is token-guarded per spec:
            // a missing/invalid X-Router-Token is a 401 (the POST guard above
            // only covers POSTs), and the snapshot leaves no cacheable trace
            // (sendJson adds no-store like every dynamic reply).
            if (!tokenMatches(req.headers["x-router-token"], entry.token)) {
                sendJson(res, 401, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
                return true;
            }
            sendJson(res, 200, routingHistory.snapshot());
            return true;
        }

        if (url.pathname === "/routers/history") {
            // Issue #915: token-guarded listing for the canvas «Historial»
            // panel. Same contract as /routers/metrics and /failover/export
            // (#891): a missing/invalid X-Router-Token is a 401, a bad ?limit
            // is a curated 400 (never an echo of the input), and the reply
            // leaves no cacheable trace (sendJson adds no-store). The entries
            // are the persisted decision log (persistence/history-store.mjs,
            // #898) as { at, event, router } triples, newest-first — the store
            // itself keeps them oldest-first. `revision` and `undos` travel
            // alongside so the restore button can send a fresh baseRevision
            // and the panel can explain what a restore will pop.
            if (!tokenMatches(req.headers["x-router-token"], entry.token)) {
                sendJson(res, 401, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
                return true;
            }
            try {
                const rawLimit = url.searchParams.get("limit");
                let limit = ROUTERS_HISTORY_DEFAULT_LIMIT;
                if (rawLimit !== null && rawLimit.trim() !== "") {
                    const parsed = Number(rawLimit.trim());
                    if (!Number.isInteger(parsed) || parsed < 1) {
                        throw new ClientError(
                            "El parámetro limit debe ser un entero positivo.",
                            "routers-history-bad-limit"
                        );
                    }
                    limit = Math.min(parsed, ROUTERS_HISTORY_MAX_LIMIT);
                }
                const snapshot = routingHistory.snapshot();
                const entries = snapshot.history.slice(-limit).reverse();
                sendJson(res, 200, {
                    entries,
                    limit,
                    revision: await routersRevision(),
                    undos: await routersUndoDepth(),
                    persistence: snapshot.persistence ?? { persisted: false, entries: snapshot.history.length },
                });
            } catch (error) {
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        if (url.pathname === "/routers/apply-preview") {
            // Issue #772: dry-run of POST /routers/apply. Same pure pipeline the
            // apply path runs (applyRouterPatch + the validation/merge/
            // normalization saveRouting would compose), but strictly read-only:
            // no lock, no snapshot, no backup — routing.json is never touched.
            try {
                const all = await loadRouters();
                const wanted = (url.searchParams.get("name") ?? "").trim();
                const router = wanted ? all.find((r) => r.name === wanted) : all[0];
                if (!router) {
                    // Issue #690 + #688: never echo raw user input; the name is
                    // only included when it passes isSafeRouterName (shape +
                    // reserved list). Unlike the POST path's 400, the issue
                    // specifies 404 for a named router that does not exist; an
                    // empty registry stays a 400 like the POST path's.
                    sendJson(
                        res,
                        wanted ? 404 : 400,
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
                // GET is read-only, so the catalog is fetched WITHOUT refresh
                // (POST apply forces a refresh before writing; a preview must
                // not perturb extension state).
                const catalog = applyProviderKillSwitch(await fetchCatalog({ refresh: false }));
                // applyRouterPatch also accepts a bare provider array (legacy
                // loader shape); the JSDoc union keeps tsc happy either way.
                const providers = /** @type {any} */ (catalog?.providers ?? catalog);
                // Fidelity with the POST path (#710): validation and healing use
                // the same detectedCatalog() snapshot saveRouting receives.
                const saveCatalog = await detectedCatalog();
                const current = await loadRouting(saveCatalog);
                sendJson(res, 200, buildApplyPreview(router, providers, current, saveCatalog));
            } catch (error) {
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        if (url.pathname === "/routers/playground") {
            // Issue #896: playground dry-run — simulates which route/model a
            // router would pick for a prompt. Reuses the real decider's answer
            // parsing (parseRouteDecision via simulateRouteDecision) but never
            // calls the LLM nor any provider: strictly state reads (loadRouting
            // + loadRouters, in-memory catalog), nothing persisted, and the
            // reply carries no-store like every dynamic GET (#107).
            try {
                const prompt = url.searchParams.get("prompt") ?? "";
                const wanted = (url.searchParams.get("router") ?? "").trim();
                // Router resolution mirrors workflow.mjs routerDecide: the
                // active snapshot in routing.json first, then the saved
                // definitions; several saved routers without a name is a
                // curated 400, and a named router that does not exist is a
                // 404 that never echoes unsafe input (#690, like apply-preview).
                const routingDoc = await loadRouting();
                const active = routingDoc && routingDoc.activeRouter ? routingDoc.activeRouter : null;
                let router = active && (!wanted || active.name === wanted) ? active : null;
                if (!router) {
                    const all = await loadRouters();
                    router = wanted
                        ? all.find((r) => r.name === wanted) ?? null
                        : all.length === 1
                            ? all[0]
                            : null;
                    if (!router && !wanted && all.length > 1) {
                        throw new ClientError(
                            "Hay varios routers guardados; indica cuál simular con ?router=<nombre>.",
                            "playground-router-ambiguous"
                        );
                    }
                    if (!router && wanted) {
                        sendJson(res, 404, {
                            error: isSafeRouterName(wanted)
                                ? `The router «${wanted}» does not exist.`
                                : "Router not found.",
                            code: "router-not-found",
                        });
                        return true;
                    }
                    if (!router) {
                        throw new ClientError(
                            "No hay ningún router activo ni guardado que simulator.",
                            "playground-no-routers"
                        );
                    }
                }
                sendJson(res, 200, simulateRouteDecision(router, prompt));
            } catch (error) {
                sendCuratedError(res, error, reportUnexpected);
            }
            return true;
        }

        return false;
    };
}

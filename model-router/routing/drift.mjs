// Issue #878: pure stale-model-id detection for saved routers. A router keeps
// its ids verbatim when the catalog cannot confirm them (loadRouters uses
// strictModels:false on purpose, so a catalog blip never hides a router); when
// the catalog genuinely changes — a BYOK provider removed, models renamed —
// those same ids become stale. This module reports the drift; it never mutates
// anything and never runs inside the routerDecide hot path (callers decide when
// to ask: the GET /routers/drift endpoint and checkRouterDrift are opt-in).

/**
 * One stale reference inside a router document.
 * @typedef {Object} RouterDriftEntry
 * @property {string} id - the model id the catalog can no longer confirm.
 * @property {string} field - where it lives: "models" (a route) or "fallbackOrder".
 * @property {string | null} route - the route name, or null for the top-level fallbackOrder.
 * @property {"unknown" | "ambiguous"} reason - "unknown": no catalog match; "ambiguous": a
 *   bare id matching more than one provider (resolveOrNull refuses to guess there too).
 */

/**
 * One stale router.
 * @typedef {Object} RouterDriftReport
 * @property {string} name - the router name.
 * @property {RouterDriftEntry[]} staleIds
 */

/**
 * Classifies a single model id against a live catalog model list.
 * Mirrors resolveOrNull's semantics (resolution.mjs): an exact hit or a unique
 * bare-id suffix match stays fresh; an unknown qualified id never remaps across
 * providers, so it is stale; an empty catalog is a strict no-op (fresh) so the
 * caller can report "unchecked" instead.
 *
 * @param {string} id
 * @param {import("./types.mjs").CatalogModel[]} models
 * @returns {"fresh" | "unknown" | "ambiguous" | "unchecked"}
 */
function classifyId(id, models) {
    if (typeof id !== "string" || !id) return "fresh";
    if (!models.length) return "unchecked";
    if (models.some((model) => model?.id === id)) return "fresh";
    if (id.includes("/")) return "unknown";
    const matches = models.filter((model) => typeof model?.id === "string" && model.id.endsWith(`/${id}`));
    if (matches.length === 1) return "fresh";
    return matches.length > 1 ? "ambiguous" : "unknown";
}

/**
 * Collects the stale model ids of the given routers against a live catalog.
 *
 * Opt-in by construction: the only caller in the hot path contract is the
 * dedicated endpoint / the explicit checkRouterDrift API — routerDecide never
 * calls this (pinned by router-drift.test.mjs).
 *
 * @param {import("./types.mjs").RouterDoc[]} routers - routers as loadRouters returns them.
 * @param {import("./types.mjs").CatalogModel[]} models - modelsFromCatalog(detectedCatalog()).
 * @returns {{ checked: boolean, stale: RouterDriftReport[] }}
 *   `checked` is false when the catalog is empty — nothing can be confirmed, so
 *   nothing is reported (same strict no-op as resolveOrNull on an empty list).
 */
export function findRouterDrift(routers, models) {
    const list = Array.isArray(models) ? models : [];
    const checked = list.length > 0;
    const stale = [];
    for (const router of Array.isArray(routers) ? routers : []) {
        if (!router || typeof router !== "object") continue;
        const staleIds = [];
        for (const route of Array.isArray(router.routes) ? router.routes : []) {
            for (const id of Array.isArray(route?.models) ? route.models : []) {
                const verdict = classifyId(id, list);
                if (verdict === "unknown" || verdict === "ambiguous") {
                    staleIds.push({ id, field: "models", route: typeof route?.name === "string" ? route.name : null, reason: verdict });
                }
            }
        }
        for (const id of Array.isArray(router.fallbackOrder) ? router.fallbackOrder : []) {
            const verdict = classifyId(id, list);
            if (verdict === "unknown" || verdict === "ambiguous") {
                staleIds.push({ id, field: "fallbackOrder", route: null, reason: verdict });
            }
        }
        if (staleIds.length) stale.push({ name: router.name, staleIds });
    }
    return { checked, stale };
}

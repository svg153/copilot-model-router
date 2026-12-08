// Dry-run of POST /routers/apply (issue #772): composes the SAME pure
// functions saveRouting runs internally (assertValidModelPins → mergeRouting →
// normalizeRoutingModels) over the caller-supplied current routing, so the
// preview matches what applying would persist — without reading or writing
// anything. The handler owns all I/O (catalog, loadRouters, loadRouting); this
// module is pure and unit-testable.

import {
    applyRouterPatch,
    assertValidModelPins,
    mergeRouting,
    modelsFromCatalog,
    normalizeRoutingModels,
} from "../routing-core.mjs";

// Fixed display order for the diff; any extra role mergeRouting produced is
// appended defensively so the preview never hides a change.
const PREVIEW_ROLES = ["orchestrate", "plan", "execute", "verify"];

/**
 * Normalises a role pin into a stable, wire-safe description for the diff:
 * null when the role is unpinned, otherwise every field present/absent as an
 * explicit key so two pins compare structurally and the renderer never has to
 * guess which fields exist.
 *
 * @param {any} [pin]
 * @returns {{ model: string, effort: string|null, fallback: string|null, modelPolicy: string|null }|null}
 */
function describePin(pin) {
    if (!pin || typeof pin.model !== "string" || !pin.model) return null;
    return {
        model: pin.model,
        effort: typeof pin.effort === "string" && pin.effort ? pin.effort : null,
        fallback: typeof pin.fallback === "string" && pin.fallback ? pin.fallback : null,
        modelPolicy: typeof pin.modelPolicy === "string" && pin.modelPolicy ? pin.modelPolicy : null,
    };
}

/**
 * Computes the per-role and activeRouter delta between the current routing and
 * what applying the router would produce. Only changed roles are listed.
 *
 * @param {any} before - the current routing document (as loaded from disk).
 * @param {any} after - the normalized routing the apply would persist.
 * @returns {{ roles: Array<{ role: string, from: object|null, to: object|null }>, activeRouter: { from: string|null, to: string|null }|null, changed: boolean }}
 */
export function buildApplyDiff(before, after) {
    const beforeRoles = before && typeof before.roles === "object" ? before.roles : {};
    const afterRoles = after && typeof after.roles === "object" ? after.roles : {};
    const roleOrder = [
        ...PREVIEW_ROLES,
        ...Object.keys(afterRoles).filter((role) => !PREVIEW_ROLES.includes(role)),
    ];
    const roles = [];
    for (const role of roleOrder) {
        const from = describePin(beforeRoles[role]);
        const to = describePin(afterRoles[role]);
        if (JSON.stringify(from) !== JSON.stringify(to)) roles.push({ role, from, to });
    }
    const fromActive = before && before.activeRouter && typeof before.activeRouter.name === "string"
        ? before.activeRouter.name
        : null;
    const toActive = after && after.activeRouter && typeof after.activeRouter.name === "string"
        ? after.activeRouter.name
        : null;
    const activeRouter = fromActive !== toActive ? { from: fromActive, to: toActive } : null;
    return { roles, activeRouter, changed: roles.length > 0 || activeRouter !== null };
}

/**
 * Builds the full apply-preview payload (issue #772). Mirrors the POST
 * /routers/apply contract: the patch comes from applyRouterPatch over the live
 * providers, then the exact validation/merge/normalization pipeline saveRouting
 * would run is composed here in memory. Invalid pins surface as the same
 * curated ClientError the POST path answers with; nothing is persisted.
 *
 * @param {any} router - the router document to preview applying.
 * @param {any} providers - catalog (or bare provider array) used to build the patch.
 * @param {any} currentRouting - the current routing document (healed as loadRouting would).
 * @param {any} [validationCatalog] - catalog used for pin validation/normalization; defaults to `providers`. POST apply validates against detectedCatalog(); callers pass that same snapshot here for fidelity.
 * @returns {{ preview: true, name: string, before: object, routing: object, diff: object, unresolved: string[], matched: Record<string, string> }}
 */
export function buildApplyPreview(router, providers, currentRouting, validationCatalog) {
    const { patch, unresolved, matched } = applyRouterPatch(router, providers);
    const models = modelsFromCatalog(validationCatalog !== undefined ? validationCatalog : providers);
    // Same gate as saveRouting (#388): only the incoming patch is validated,
    // so a bad router fails the preview with the POST path's exact error.
    assertValidModelPins(patch, models);
    const routing = normalizeRoutingModels(mergeRouting(currentRouting, patch), models);
    return {
        preview: true,
        name: typeof router?.name === "string" ? router.name : "",
        before: currentRouting,
        routing,
        diff: buildApplyDiff(currentRouting, routing),
        unresolved,
        matched,
    };
}

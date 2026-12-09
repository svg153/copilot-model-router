// Routing core (issue #84, split #445): catalog shape, model-id healing, merge
// rules, default routing and the injected policy prose. Pure data and functions
// — no disk IO here; persistence lives in routing-persistence.mjs and the
// availability table in routing-diagnostics.mjs. routing.mjs re-exports
// everything so existing consumers keep importing from one module.
//
// Issue #445 split the monolith into focused domain modules under ./routing/:
//
//   routing/errors.mjs      — ClientError
//   routing/constants.mjs   — shared constants and configuration
//   routing/catalog.mjs     — catalog normalization, fallback, provider labels
//   routing/resolution.mjs  — model-id resolution and healing
//   routing/defaults.mjs    — default routing and catalog loader
//   routing/policy.mjs      — policy prose generation
//   routing/merge.mjs       — config merge logic and wire projection
//   routing/routers.mjs     — router validation, application, decision
//   routing/playground.mjs   — playground dry-run decision simulation (#896)
//
// normalizeRouterDoc stays here because client-error-contract.test.mjs pins its
// location in this file (static scan for ClientError-only throws).

import { ClientError } from "./routing/errors.mjs";
import { EFFORT_LEVELS, MODEL_POLICIES } from "./routing/constants.mjs";
import { resolveOrNull } from "./routing/resolution.mjs";
import { isSafeRouterName, ROUTER_NAME_RE } from "./routing/routers.mjs";

// Re-export all domain modules so existing consumers keep importing from here.
export { COPILOT_HOME, PRICE_TIERS, EXPENSIVE_TIERS, EXTERNAL_PROVIDER_ID, EXTERNAL_PROVIDER_LABEL, DEFAULT_PROVIDER_LABELS, EFFORT_LEVELS, MODEL_POLICIES, BUILTIN_SUBAGENT_TYPES, WORKFLOW_ROLES } from "./routing/constants.mjs";
export { ClientError } from "./routing/errors.mjs";
export { fallbackProviderLabel, FALLBACK_MODELS, buildFallbackCatalog, normalizeCatalog, modelsFromCatalog, expensiveModelIds, parseDisabledProviders, readDisabledProviders, applyProviderKillSwitch } from "./routing/catalog.mjs";
export { resolveModelId, normalizeRoutingModels, findInvalidModelPins, assertValidModelPins, resolveOrNull, isNormalizationCacheEnabled, setNormalizationCacheTtl, clearNormalizationCache, normalizationCacheStats } from "./routing/resolution.mjs";
export { DEFAULT_ROUTING, setDefaultCatalogLoader, detectedCatalog, defaultRoutingFor } from "./routing/defaults.mjs";
export { policyProse } from "./routing/policy.mjs";
export { mergeRouting, toSubagentSettings } from "./routing/merge.mjs";
export { ROUTER_NAME_RE, ROUTER_NAME_RESERVED_RE, isSafeRouterName, parseRouting, applyRouterPatch, routerDecidePrompt, parseRouteDecision } from "./routing/routers.mjs";
export { simulateRouteDecision } from "./routing/playground.mjs";
export { parseFallbackOrder, isFailoverableError, runWithFailover, createFailoverRunner } from "./routing/failover.mjs";
export { findRouterDrift } from "./routing/drift.mjs";

/**
 * Validates and normalizes a router document. Throws with human-readable
 * Spanish messages (the canvas shows them verbatim). `strictModels` decides
 * what an id the catalog cannot confirm means: a save refuses it, a load keeps
 * it as written so a catalog blip does not hide a whole router (the apply step
 * reports unresolved ids instead).
 */
export function normalizeRouterDoc(doc, models = [], { strictModels = true } = {}) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        throw new ClientError("El router debe ser un objeto JSON.", "invalid-router-doc");
    }
    if (doc.version !== undefined && doc.version !== 1) {
        throw new ClientError("El router debe tener version: 1.", "invalid-router-doc");
    }
    const name = typeof doc.name === "string" ? doc.name.trim() : "";
    // isSafeRouterName, not the bare regex: the name becomes a filename
    // (issue #162 — lowercase Windows device names pass the regex).
    if (!isSafeRouterName(name)) {
        throw new ClientError(
            "Nombre de router inválido: 1-64 caracteres en minúsculas (letras, dígitos y guiones), empezando por letra o dígito.",
                        "invalid-router-name"
        );
    }
    // Issue #746: optional explicit priority that decides the routers-list
    // order (the reorder buttons in the routers tab). Must be a non-negative
    // safe integer so the loader can always sort on it; routers without a
    // priority are sorted by router name after every prioritized router.
    let priority;
    if (doc.priority !== undefined) {
        priority = doc.priority;
        if (!Number.isSafeInteger(priority) || priority < 0) {
            throw new ClientError(
                `El router «${name}»: priority debe ser un entero >= 0.`,
                "invalid-router-doc"
            );
        }
    }
    const switching = doc.switching === undefined ? "manual" : doc.switching;
    if (switching !== "auto" && switching !== "manual") {
        throw new ClientError(`El router «${name}»: switching debe ser "auto" o "manual".`, "invalid-router-doc");
    }
    const list = Array.isArray(models) ? models : [];
    // Issue #838: opt-in failover chain. Validated like the route models: ids
    // resolve against the catalog (a strict save refuses unconfirmed ids, a
    // load keeps them as written), duplicates collapse, and an absent property
    // stays absent — empty/absent means no failover, the issue's default.
    let fallbackOrder;
    if (doc.fallbackOrder !== undefined) {
        if (!Array.isArray(doc.fallbackOrder)) {
            throw new ClientError(
                `El router «${name}»: fallbackOrder debe ser un array de ids de modelo.`,
                "invalid-router-doc"
            );
        }
        const seenFallback = new Set();
        fallbackOrder = [];
        for (const raw of doc.fallbackOrder) {
            if (typeof raw !== "string" || !raw.trim()) {
                throw new ClientError(
                    `El router «${name}»: fallbackOrder tiene un modelo vacío o no textual.`,
                    "invalid-router-doc"
                );
            }
            const id = raw.trim();
            if (seenFallback.has(id)) continue;
            seenFallback.add(id);
            const resolved = resolveOrNull(id, list);
            if (resolved === null) {
                if (strictModels && list.length) {
                    throw new ClientError(
                        `El router «${name}»: el modelo «${id}» de fallbackOrder no se resuelve contra el catálogo actual.`,
                        "pins-unconfirmed"
                    );
                }
                fallbackOrder.push(id);
            } else {
                fallbackOrder.push(resolved);
            }
        }
    }
    if (!Array.isArray(doc.routes) || !doc.routes.length) {
        throw new ClientError(`El router «${name}» necesita al menos una ruta.`, "invalid-router-doc");
    }
    const seen = new Set();
    const routes = doc.routes.map((route, index) => {
        if (!route || typeof route !== "object" || Array.isArray(route)) {
            throw new ClientError(`El router «${name}»: la ruta #${index + 1} debe ser un objeto.`, "invalid-router-doc");
        }
        const routeName = typeof route.name === "string" ? route.name.trim() : "";
        if (!ROUTER_NAME_RE.test(routeName)) {
            throw new ClientError(
                `El router «${name}»: nombre de ruta inválido en la ruta #${index + 1};                 usa el mismo formato que el nombre del router.`,
                                "invalid-router-doc"
            );
        }
        if (seen.has(routeName)) {
            throw new ClientError(`El router «${name}»: nombre de ruta duplicado «${routeName}».`, "invalid-router-doc");
        }
        seen.add(routeName);
        if (!Array.isArray(route.models) || !route.models.length) {
            throw new ClientError(`El router «${name}»: la ruta «${routeName}» necesita al menos un modelo.`, "invalid-router-doc");
        }
        const modelIds = [];
        for (const raw of route.models) {
            if (typeof raw !== "string" || !raw.trim()) {
                throw new ClientError(`El router «${name}»: la ruta «${routeName}» tiene un modelo vacío o no textual.`, "invalid-router-doc");
            }
            const id = raw.trim();
            const resolved = resolveOrNull(id, list);
            if (resolved === null) {
                if (strictModels && list.length) {
                    throw new ClientError(
                        `El router «${name}»: el modelo «${id}» de la ruta «${routeName}»                         no se resuelve contra el catálogo actual.`,
                                                "pins-unconfirmed"
                    );
                }
                modelIds.push(id);
            } else {
                modelIds.push(resolved);
            }
        }
        const effort = route.effort === undefined || route.effort === null ? undefined : route.effort;
        if (effort !== undefined && !EFFORT_LEVELS.includes(effort)) {
            throw new ClientError(
                `El router «${name}»: effort inválido «${effort}» en la ruta «${routeName}»;                 usa ${EFFORT_LEVELS.join(", ")}.`,
                                "invalid-router-doc"
            );
        }
        const enforcement = route.enforcement === undefined ? "preferred" : route.enforcement;
        if (!MODEL_POLICIES.includes(enforcement)) {
            throw new ClientError(
                `El router «${name}»:                 enforcement debe ser "preferred" o "required" en la ruta «${routeName}».`,
                                "invalid-router-doc"
            );
        }
        const out = { name: routeName, models: modelIds };
        if (effort !== undefined) out.effort = effort;
        if (typeof route.when === "string" && route.when.trim()) out.when = route.when.trim();
        if (typeof route.guidance === "string" && route.guidance.trim()) out.guidance = route.guidance.trim();
        out.enforcement = enforcement;
        return out;
    });
    const out = { version: 1, name, switching, routes };
    if (typeof doc.displayName === "string" && doc.displayName.trim()) out.displayName = doc.displayName.trim();
    if (typeof doc.description === "string" && doc.description.trim()) out.description = doc.description.trim();
    if (priority !== undefined) out.priority = priority;
    if (fallbackOrder !== undefined) out.fallbackOrder = fallbackOrder;
    return out;
}

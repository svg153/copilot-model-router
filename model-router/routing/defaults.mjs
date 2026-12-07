// Default routing configuration and catalog loader.
// Issue #445: extracted from routing-core.mjs.

import { BUILTIN_SUBAGENT_TYPES, DEFAULT_PROVIDER_LABELS, EXTERNAL_PROVIDER_ID } from "./constants.mjs";
import { resolveModelId } from "./resolution.mjs";
import { modelsFromCatalog } from "./catalog.mjs";

const ROUTED_MODEL_PROVIDER_ID = EXTERNAL_PROVIDER_ID;
const ROUTED_MODEL_PREFIX = ROUTED_MODEL_PROVIDER_ID ? `${ROUTED_MODEL_PROVIDER_ID}/` : "";
const CHEAP = `${ROUTED_MODEL_PREFIX}qwen3.8-flash`;

/** @type {import("./types.mjs").RoutingConfig} */
export const DEFAULT_ROUTING = {
    version: 1,
    // Provider display names, so the canvas can label a BYOK group without this
    // file having to know the provider id.
    providerLabels: { ...DEFAULT_PROVIDER_LABELS },
    roles: {
        orchestrate: { model: `${ROUTED_MODEL_PREFIX}deepseek-v4-flash`, effort: "high" },
        plan: { model: `${ROUTED_MODEL_PREFIX}glm5.3-flash`, effort: "max" },
        execute: { model: CHEAP, effort: "low" },
        verify: { model: `${ROUTED_MODEL_PREFIX}mimo-v2.6-flash`, effort: "medium" },
    },
    // Applied to the live session through session.rpc.tools.updateSubagentSettings.
    //
    // modelPolicy "required" means the agent cannot override these pins: an explicit
    // model passed to the task tool is refused instead of escalating to a premium
    // model. Use "preferred" to make them advisory again.
    subagents: {
        agents: Object.fromEntries(
            BUILTIN_SUBAGENT_TYPES.map((type) => [
                type,
                {
                    model: CHEAP,
                    effortLevel: "low",
                    contextTier: "inherit",
                    modelPolicy: "required",
                },
            ])
        ),
        maxConcurrency: 4,
    },
};

/** @type {(() => any) | null} */
let defaultCatalogLoader = null;

/**
 * Lets the extension supply the detected catalog, so first-run defaults can be derived from it.
 *
 * @param {(() => any) | null | undefined} fn - null disarms the loader.
 * @returns {void}
 */
export function setDefaultCatalogLoader(fn) {
    defaultCatalogLoader = typeof fn === "function" ? fn : null;
}

/**
 * @returns {Promise<import("./types.mjs").CatalogProvider[]>} the live catalog, or [] when none is registered or the loader throws.
 */
export async function detectedCatalog() {
    if (!defaultCatalogLoader) return [];
    try {
        return await defaultCatalogLoader();
    } catch {
        return [];
    }
}

/**
 * First-run defaults derived from whatever catalog this machine actually has, so
 * a fresh install prefers the four configured stage models even when they are
 * not currently in the catalog, rather than silently routing to another model.
 * Falls back to DEFAULT_ROUTING when there is no catalog to choose from.
 *
 * Existing persisted roles are merged separately and are never replaced here.
 *
 * @param {import("./types.mjs").CatalogProvider[]} [catalog]
 * @returns {Object} a {@link import("./types.mjs").RoutingConfig}-shaped document.
 */
export function defaultRoutingFor(catalog = []) {
    const models = modelsFromCatalog(catalog);
    if (!models.length) return DEFAULT_ROUTING;

    const stageModel = (role) => resolveModelId(DEFAULT_ROUTING.roles[role].model, models);
    const executeModel = stageModel("execute");

    return {
        ...DEFAULT_ROUTING,
        roles: {
            orchestrate: { model: stageModel("orchestrate"), effort: "high" },
            plan: { model: stageModel("plan"), effort: "max" },
            execute: { model: executeModel, effort: "low" },
            verify: { model: stageModel("verify"), effort: "medium" },
        },
        subagents: {
            ...DEFAULT_ROUTING.subagents,
            agents: Object.fromEntries(
                BUILTIN_SUBAGENT_TYPES.map((type) => [
                    type,
                    {
                        model: executeModel,
                        effortLevel: "low",
                        contextTier: "inherit",
                        modelPolicy: "required",
                    },
                ])
            ),
        },
    };
}

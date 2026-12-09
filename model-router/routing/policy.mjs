// Policy prose generation for the injected routing policy.
// Issue #445: extracted from routing-core.mjs.

import { BUILTIN_SUBAGENT_TYPES, EFFORT_LEVELS, EXPENSIVE_TIERS } from "./constants.mjs";
import { expensiveModelIds, modelsFromCatalog } from "./catalog.mjs";
import { sanitizePromptText } from "./prompt-safety.mjs";

/**
 * Issue #914: the model ids of the activeRouter snapshot are validated against
 * the received catalog before interpolation into <model-routing-policy>: an id
 * the catalog does not confirm is dropped with a console warning instead of
 * being interpolated (the console is the only channel that sees the raw value —
 * the prompt never does). An empty catalog means there is nothing to validate
 * against (lenient path, e.g. a session without a model list), so the pins pass
 * through sanitized rather than being silently stripped.
 *
 * @param {any} models - the route's raw `models` value
 * @param {Set<string>} known - the catalog's model ids (empty = skip validation)
 * @returns {{ kept: unknown[]; dropped: unknown[] }}
 */
function partitionRouteModels(models, known) {
    const raw = Array.isArray(models) ? models.filter((model) => typeof model === "string" && model) : [];
    if (!known.size) return { kept: raw, dropped: [] };
    const kept = raw.filter((model) => known.has(model));
    return { kept, dropped: raw.filter((model) => !kept.includes(model)) };
}

/**
 * The `<model-routing-policy>` lines for an applied router (issue #68): its
 * routes with `when` criteria, so the agent picks by task shape instead of by
 * habit. Routing only takes effect where a model is chosen — delegation
 * boundaries — and the block says so, so nobody expects mid-turn rerouting.
 *
 * @param {import("./types.mjs").RouterDoc | null | undefined} active
 * @param {import("./types.mjs").CatalogProvider[]} [catalog]
 * @returns {string[]}
 */
function activeRouterLines(active, catalog = []) {
    if (!active || typeof active !== "object" || !Array.isArray(active.routes) || !active.routes.length) return [];
    const known = new Set(modelsFromCatalog(catalog).map((model) => model.id));
    const switching = active.switching === "auto" ? "auto" : "manual";
    const lines = [
        // Issue #856: free-text fields (displayName/name/when/fallbackOrder) are
        // sanitized before interpolation so a config value cannot break out of
        // the <model-routing-policy> section. Issue #914: route model pins and
        // effort levels are additionally validated against the catalog.
        `Active router: "${sanitizePromptText(active.displayName || active.name)}" (switching: ${switching}).`,
        "Routes of the active router — pick the route whose `when` criterion matches the task; if none matches, keep the role defaults above:",
        ...active.routes.map((route) => {
            const { kept, dropped } = partitionRouteModels(route.models, known);
            if (dropped.length) {
                console.warn(
                    `[model-router] Active router: model pin(s) ${dropped.map((id) => `«${sanitizePromptText(id)}»`).join(", ")} ` +
                        "no lo(s) confirma el catálogo actual; se descartan del texto de política."
                );
            }
            const models = kept.length ? kept.map((model) => sanitizePromptText(model)).join(", ") : "(none)";
            const bits = [`- ${sanitizePromptText(route.name)}: models ${models}`];
            let effortText = "";
            if (typeof route.effort === "string" && route.effort) {
                if (EFFORT_LEVELS.includes(route.effort)) {
                    effortText = route.effort;
                } else {
                    console.warn(
                        `[model-router] Active router: reasoning effort «${sanitizePromptText(route.effort)}» no válido ` +
                            `(niveles: ${EFFORT_LEVELS.join(", ")}); se descarta del texto de política.`
                    );
                }
            }
            if (effortText) bits.push(`(effort: ${sanitizePromptText(effortText)})`);
            if (route.enforcement === "required") bits.push("(required)");
            return bits.join(" ");
        }),
        ...active.routes
            .filter((route) => route.when)
            .map((route) => `  - ${sanitizePromptText(route.name)} when: ${sanitizePromptText(route.when)}`),
    ];
    if (switching === "auto") {
        lines.push(
            "With switching \"auto\", the plan-then-execute workflow consults a cheap decider model per stage and may override the stage model with the chosen route's first model.",
            "To decide a route explicitly, invoke run_dynamic_workflow with name \"router-decide\" and args { task }."
        );
    }
    lines.push(
        "Limitation: routing applies at delegation boundaries (subagent spawns, workflow stages, session kickoff). It cannot re-route a turn that is already in flight."
    );
    // Issue #838: make the opt-in failover chain visible in the policy prose —
    // the failover must never be a silent switch.
    if (Array.isArray(active.fallbackOrder) && active.fallbackOrder.length) {
        lines.push(
            `Failover order: if the pinned provider of a route answers 5xx or times out, retry exactly once with ${sanitizePromptText(active.fallbackOrder.join(", "))}; the response must report which model actually served (no silent switch).`
        );
    }
    return lines;
}

/**
 * Human-readable policy injected into the session so the agent routes deliberately.
 *
 * @param {import("./types.mjs").RoutingConfig} routing
 * @param {import("./types.mjs").CatalogProvider[]} [catalog]
 * @returns {string}
 */
export function policyProse(routing, catalog = []) {
    // A non-empty fallback array is a permission to the agent, not an automatic
    // retry the runtime performs; render it as such so prose and config agree.
    // Issue #914: fallback ids are sanitized before interpolation (free text
    // from local config).
    const fallbackSuffix = (entry) =>
        Array.isArray(entry?.fallback) && entry.fallback.length
            ? ` (if it does not respond, you may also use: ${entry.fallback.map((model) => sanitizePromptText(model)).join(", ")})`
            : "";

    // Issue #914: role pins come from routing.json (validated at save time), so
    // a pin the catalog does not confirm is warned about but kept verbatim —
    // dropping it would strip the policy prose of the pin the runtime honors.
    const knownRoleModelIds = new Set(modelsFromCatalog(catalog).map((model) => model.id));
    const warnUnconfirmedRoleModel = (role) => {
        const model = routing.roles?.[role]?.model;
        if (knownRoleModelIds.size && typeof model === "string" && model && !knownRoleModelIds.has(model)) {
            console.warn(
                `[model-router] Rol "${role}": el pin «${sanitizePromptText(model)}» no lo confirma el catálogo actual; ` +
                    "se conserva tal cual (corrígelo desde el panel de routing)."
            );
        }
    };

    const agents = BUILTIN_SUBAGENT_TYPES.map((type) => ({
        type,
        entry: routing.subagents?.agents?.[type],
    })).filter(({ entry }) => entry?.model);

    for (const role of ["orchestrate", "plan", "execute", "verify"]) warnUnconfirmedRoleModel(role);

    const enforced = agents.filter(({ entry }) => entry.modelPolicy === "required");
    const advisory = agents.filter(({ entry }) => entry.modelPolicy !== "required");

    const lines = [
        // Issue #914: subagent pins are sanitized before interpolation, same as
        // the role lines above.
        ...enforced.map(({ type, entry }) => `- ${type} -> ${sanitizePromptText(entry.model)} (enforced)${fallbackSuffix(entry)}`),
        ...advisory.map(({ type, entry }) => `- ${type} -> ${sanitizePromptText(entry.model)} (advisory)${fallbackSuffix(entry)}`),
    ];

    const enforcement = [];
    if (enforced.length) {
        enforcement.push(
            `Enforced (modelPolicy=required) for ${enforced.map(({ type }) => type).join(", ")}` +
                ": spawning one of those subagent types always uses the pinned model, and an explicit model override is refused."
        );
    }
    if (advisory.length) {
        enforcement.push(
            `Advisory (modelPolicy=preferred) for ${advisory.map(({ type }) => type).join(", ")}` +
                ": the pin is the default, but an explicit model override wins."
        );
    }

    const expensive = expensiveModelIds(catalog);
    const free = catalog
        .flatMap((group) => group.models)
        .filter((model) => model.external && !EXPENSIVE_TIERS.has(model.tier))
        .map((model) => model.id);

    const budget = [];
    if (expensive.length) {
        budget.push(
            `Avoid these high/very-high cost models unless the task genuinely needs them: ${expensive.join(", ")}.`
        );
    }
    if (free.length) {
        budget.push(
            `These models come from the second provider and are not billed against the Copilot plan, ` +
                `so prefer them for bulk work: ${free.join(", ")}.`
        );
    }

    return [
        "<model-routing-policy>",
        "Model routing is configured for this machine. Follow it instead of leaving model choice to Auto.",
        // Issue #914: role model/effort values are sanitized before
        // interpolation, and an unconfirmed role pin is warned about (kept).
        `- Orchestration / task decomposition / planning targets -> ${sanitizePromptText(routing.roles.orchestrate.model)} (reasoning effort: ${sanitizePromptText(routing.roles.orchestrate.effort)})${fallbackSuffix(routing.roles.orchestrate)}`,
        "Orchestrate produces decomposition and targets for Plan; it must not implement changes.",
        `- Detailed planning / architecture / hard reasoning -> ${sanitizePromptText(routing.roles.plan.model)} (reasoning effort: ${sanitizePromptText(routing.roles.plan.effort)})${fallbackSuffix(routing.roles.plan)}`,
        `- Bulk execution, searching, summarizing, mechanical edits -> ${sanitizePromptText(routing.roles.execute.model)}${fallbackSuffix(routing.roles.execute)}`,
        `- Verification and cross-checking -> ${sanitizePromptText(routing.roles.verify.model)}${fallbackSuffix(routing.roles.verify)}`,
        "Pinned subagent types:",
        ...lines,
        ...enforcement,
        ...budget,
        `For the plan-then-execute workflow, invoke run_dynamic_workflow with name "plan-then-execute".`,
        "Do not switch the session to Auto for bulk work; Auto escalates to premium models.",
        ...activeRouterLines(routing.activeRouter, catalog),
        "</model-routing-policy>",
    ].join("\n");
}

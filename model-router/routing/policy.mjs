// Policy prose generation for the injected routing policy.
// Issue #445: extracted from routing-core.mjs.

import { BUILTIN_SUBAGENT_TYPES, EXPENSIVE_TIERS } from "./constants.mjs";
import { expensiveModelIds } from "./catalog.mjs";
import { sanitizePromptText } from "./prompt-safety.mjs";

/**
 * The `<model-routing-policy>` lines for an applied router (issue #68): its
 * routes with `when` criteria, so the agent picks by task shape instead of by
 * habit. Routing only takes effect where a model is chosen — delegation
 * boundaries — and the block says so, so nobody expects mid-turn rerouting.
 *
 * @param {import("./types.mjs").RouterDoc | null | undefined} active
 * @returns {string[]}
 */
function activeRouterLines(active) {
    if (!active || typeof active !== "object" || !Array.isArray(active.routes) || !active.routes.length) return [];
    const switching = active.switching === "auto" ? "auto" : "manual";
    const lines = [
        // Issue #856: free-text fields (displayName/name/when/fallbackOrder) are
        // sanitized before interpolation so a config value cannot break out of
        // the <model-routing-policy> section.
        `Active router: "${sanitizePromptText(active.displayName || active.name)}" (switching: ${switching}).`,
        "Routes of the active router — pick the route whose `when` criterion matches the task; if none matches, keep the role defaults above:",
        ...active.routes.map((route) => {
            const models = Array.isArray(route.models) ? route.models.join(", ") : "(none)";
            const bits = [`- ${sanitizePromptText(route.name)}: models ${models}`];
            if (route.effort) bits.push(`(effort: ${route.effort})`);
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
    const fallbackSuffix = (entry) =>
        Array.isArray(entry?.fallback) && entry.fallback.length
            ? ` (if it does not respond, you may also use: ${entry.fallback.join(", ")})`
            : "";

    const agents = BUILTIN_SUBAGENT_TYPES.map((type) => ({
        type,
        entry: routing.subagents?.agents?.[type],
    })).filter(({ entry }) => entry?.model);

    const enforced = agents.filter(({ entry }) => entry.modelPolicy === "required");
    const advisory = agents.filter(({ entry }) => entry.modelPolicy !== "required");

    const lines = [
        ...enforced.map(({ type, entry }) => `- ${type} -> ${entry.model} (enforced)${fallbackSuffix(entry)}`),
        ...advisory.map(({ type, entry }) => `- ${type} -> ${entry.model} (advisory)${fallbackSuffix(entry)}`),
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
        `- Orchestration / task decomposition / planning targets -> ${routing.roles.orchestrate.model} (reasoning effort: ${routing.roles.orchestrate.effort})${fallbackSuffix(routing.roles.orchestrate)}`,
        "Orchestrate produces decomposition and targets for Plan; it must not implement changes.",
        `- Detailed planning / architecture / hard reasoning -> ${routing.roles.plan.model} (reasoning effort: ${routing.roles.plan.effort})${fallbackSuffix(routing.roles.plan)}`,
        `- Bulk execution, searching, summarizing, mechanical edits -> ${routing.roles.execute.model}${fallbackSuffix(routing.roles.execute)}`,
        `- Verification and cross-checking -> ${routing.roles.verify.model}${fallbackSuffix(routing.roles.verify)}`,
        "Pinned subagent types:",
        ...lines,
        ...enforcement,
        ...budget,
        `For the plan-then-execute workflow, invoke run_dynamic_workflow with name "plan-then-execute".`,
        "Do not switch the session to Auto for bulk work; Auto escalates to premium models.",
        ...activeRouterLines(routing.activeRouter),
        "</model-routing-policy>",
    ].join("\n");
}

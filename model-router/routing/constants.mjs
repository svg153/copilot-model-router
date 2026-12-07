// Shared constants and configuration values for the routing domain.
// Issue #445: extracted from routing-core.mjs to reduce monolith size.

import { env } from "./env.mjs";

export const COPILOT_HOME = env.COPILOT_HOME;

/**
 * Price tiers the runtime reports for GitHub-hosted models. Tiers are relative
 * token cost, not absolute prices, which is what matters for routing.
 *
 * @type {import("./types.mjs").PriceTier[]}
 */
export const PRICE_TIERS = ["low", "medium", "high", "very_high"];

/** Tiers the injected policy tells the agent to keep out of bulk work. */
export const EXPENSIVE_TIERS = new Set(["high", "very_high"]);

/**
 * A second, provider-prefixed model source is optional. Ids from such a provider
 * look like `<provider>/<model>`, which is how the runtime disambiguates them
 * from GitHub-hosted models, so nothing here has to know the provider id — it is
 * only needed as a *default* for machines that want out-of-box cheap routing.
 *
 *   setx MODEL_ROUTER_PROVIDER_ID "<id>"
 *   setx MODEL_ROUTER_PROVIDER_LABEL "<display name>"
 */
export const EXTERNAL_PROVIDER_ID = env.MODEL_ROUTER_PROVIDER_ID;
export const EXTERNAL_PROVIDER_LABEL = env.MODEL_ROUTER_PROVIDER_LABEL;

/**
 * Display labels for model providers, keyed by provider id.
 *
 * The runtime labels GitHub-hosted models itself but reports no label for a
 * registry BYOK provider, so those names come from here. They are persisted in
 * routing.json and editable from the canvas, so the name on screen is the user's
 * rather than something baked into this file.
 */
export const DEFAULT_PROVIDER_LABELS = {
    copilot: "GitHub Copilot",
    ...(EXTERNAL_PROVIDER_ID
        ? { [EXTERNAL_PROVIDER_ID]: EXTERNAL_PROVIDER_LABEL || EXTERNAL_PROVIDER_ID }
        : {}),
};

/**
 * @type {import("./types.mjs").EffortLevel[]}
 */
export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

/**
 * How strictly a pinned subagent model is enforced (AgentModelPolicy in the SDK).
 *
 * "required" refuses an explicit model override, so a caller cannot escalate a
 * subagent to a premium model. "preferred" is advisory: the pin is the default
 * but an explicit model wins. Absent means the runtime default applies.
 *
 * @type {import("./types.mjs").ModelPolicy[]}
 */
export const MODEL_POLICIES = ["required", "preferred"];

/**
 * Built-in subagent types this extension pins a model for.
 *
 * @type {string[]}
 */
export const BUILTIN_SUBAGENT_TYPES = [
    "explore",
    "task",
    "general-purpose",
    "code-review",
    "research",
    "security-review",
];

/**
 * @type {import("./types.mjs").WorkflowRole[]}
 */
export const WORKFLOW_ROLES = ["orchestrate", "plan", "execute", "verify"];

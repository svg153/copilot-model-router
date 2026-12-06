// Routing core (issue #84): catalog shape, model-id healing, merge rules,
// default routing and the injected policy prose. Pure data and functions —
// no disk IO here; persistence lives in routing-persistence.mjs and the
// availability table in routing-diagnostics.mjs. routing.mjs re-exports
// everything so existing consumers keep importing from one module.

import { join } from "node:path";
import { homedir } from "node:os";
import { applyEnrichment } from "./enrichment.mjs";

export const COPILOT_HOME = process.env.COPILOT_HOME || join(homedir(), ".copilot");

/**
 * Issue #108: a user-facing, closed-set error. The HTTP API (server.mjs) only
 * echoes these messages to the canvas; any other error is unexpected and gets
 * a generic 500 instead, with its detail logged to the extension channel.
 * Never put secrets, filesystem paths or third-party SDK text in one.
 */
export class ClientError extends Error {
    constructor(message) {
        super(message);
        this.name = "ClientError";
    }
}

/**
 * Price tiers the runtime reports for GitHub-hosted models. Tiers are relative
 * token cost, not absolute prices, which is what matters for routing.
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
export const EXTERNAL_PROVIDER_ID =
    process.env.MODEL_ROUTER_PROVIDER_ID || "";
export const EXTERNAL_PROVIDER_LABEL = process.env.MODEL_ROUTER_PROVIDER_LABEL || "";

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
const ROUTED_MODEL_PROVIDER_ID = EXTERNAL_PROVIDER_ID;

/**
 * A bring-your-own-key provider usually reports its own opaque id (a UUID or a
 * hostname) as the label. Showing that verbatim in the panel is unreadable, so
 * mark it as BYOK and shorten the id; the user can give it a real name in
 * providerLabels (the Catalog tab's provider-label editor prefills it).
 * An empty/missing id still gets the "BYOK · " prefix, which is what the
 * catalog/renderer uses to recognize a generated fallback (issue #83).
 */
export function fallbackProviderLabel(providerId) {
    const id = String(providerId ?? "").trim();
    if (!id) return "BYOK · (sin etiqueta)";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return `BYOK · ${id.slice(0, 8)}`;
    }
    if (id.length > 28) return `BYOK · ${id.slice(0, 12)}…`;
    return id;
}

/**
 * The catalog is fetched live from the session (see normalizeCatalog). This is
 * only what the canvas shows when that call fails — a session without auth, or
 * an older runtime — so the panel still renders something useful.
 */
export const FALLBACK_MODELS = [
    { id: "claude-opus-5.5", label: "Claude Opus 5.5", tier: "high" },
    { id: "claude-haiku-5.5", label: "Claude Haiku 5.5", tier: "low" },
    { id: "gpt-5.4-mini", label: "GPT-5.4 mini", tier: "low" },
];

export function buildFallbackCatalog(providerLabels = DEFAULT_PROVIDER_LABELS) {
    const groups = new Map();
    for (const model of FALLBACK_MODELS) {
        const slash = model.id.indexOf("/");
        const providerId = slash > 0 ? model.id.slice(0, slash) : "copilot";
        let group = groups.get(providerId);
        if (!group) {
            group = {
                id: providerId,
                label: providerLabels[providerId] || (providerId === "copilot" ? "GitHub Copilot" : fallbackProviderLabel(providerId)),
                ordering: slash > 0 ? 1 : 0,
                models: [],
            };
            groups.set(providerId, group);
        }
        group.models.push(model);
    }
    return [...groups.values()];
}

/**
 * Normalizes the session's own model list (session.rpc.model.list) into the
 * catalog shape the canvas renders and the policy text reasons about.
 *
 * Nothing about which models exist is hard-coded here: ids, display names,
 * vendors and price tiers all come from the runtime, so a model added to the
 * plan (or a provider added to the machine) shows up without touching this file.
 * BYOK models are recognized by the `provider/model` id shape the runtime gives
 * them, so no provider id has to be maintained either.
 *
 * `enrichment` is the public snapshot loaded by enrichment.mjs. It only fills
 * gaps the runtime leaves — notably the vendor and per-token price of a BYOK
 * model — so passing null simply yields the runtime's own view.
 */
export function normalizeCatalog(modelList, providerLabels = DEFAULT_PROVIDER_LABELS, enrichment = null) {
    const entries = Array.isArray(modelList?.list) ? modelList.list : [];
    const prices = new Map(
        (Array.isArray(modelList?.modelPriceCategories) ? modelList.modelPriceCategories : [])
            .filter((entry) => entry?.id)
            .map((entry) => [entry.id, entry.priceCategory])
    );
    const known = new Map(
        (Array.isArray(modelList?.providers) ? modelList.providers : [])
            .filter((entry) => entry?.id)
            .map((entry) => [entry.id, entry])
    );

    const groups = new Map();

    for (const entry of entries) {
        if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
        if (entry.model_picker_enabled === false) continue;

        const slash = entry.id.indexOf("/");
        const isByok = slash > 0;
        const providerId = isByok ? entry.id.slice(0, slash) : "copilot";
        const descriptor = known.get(providerId);

        let group = groups.get(providerId);
        if (!group) {
            group = {
                id: providerId,
                label:
                    descriptor?.label ||
                    providerLabels[providerId] ||
                    (isByok ? fallbackProviderLabel(providerId) : "GitHub Copilot"),
                ordering: descriptor?.ordering ?? (isByok ? 1 : 0),
                models: [],
            };
            groups.set(providerId, group);
        }

        const base = {
            id: entry.id,
            // A BYOK entry reports its own provider-qualified id as the display
            // name, so use the model half of the id instead.
            label: isByok ? entry.id.slice(slash + 1) : entry.name || entry.id,
            vendor: entry.vendor || null,
            // Prefer the per-model field: the price-category map omits some
            // models (HydraFusion among them). A BYOK model is not metered
            // against the Copilot plan and reports neither, so the snapshot's
            // inferred tier is what fills that in.
            tier:
                entry.model_picker_price_category ||
                prices.get(entry.id) ||
                (isByok ? "byok" : "unknown"),
            external: isByok,
        };

        group.models.push(
            enrichment?.index ? applyEnrichment(base, enrichment.index) : base
        );
    }

    const providers = [...groups.values()].sort(
        (a, b) => a.ordering - b.ordering || a.label.localeCompare(b.label)
    );
    for (const provider of providers) {
        provider.models.sort((a, b) => a.label.localeCompare(b.label));
    }
    return providers;
}

/** Flattens a catalog (the shape `normalizeCatalog` returns) into its model entries. */
export function modelsFromCatalog(catalog) {
    return (Array.isArray(catalog) ? catalog : []).flatMap((group) => group?.models ?? []);
}

/**
 * Resolves a persisted model id to the canonical id the catalog actually knows.
 *
 * A bare BYOK id (`qwen3.8-flash`) cannot be resolved by the runtime, which then
 * silently routes to a different model even under `modelPolicy: "required"`, so
 * ids are healed against the catalog wherever they are read or written.
 *
 * An exact hit wins; an id already carrying a provider prefix is returned
 * untouched, because remapping it onto a same-named model of *another* provider
 * would change who is billed; a bare id is resolved only when exactly one catalog
 * model has it as its basename, since guessing is worse than leaving a visible
 * misconfiguration.
 */
export function resolveModelId(id, models) {
    if (typeof id !== "string" || !id) return id;
    const list = Array.isArray(models) ? models : [];
    if (!list.length) return id;
    if (list.some((model) => model?.id === id)) return id;
    if (id.includes("/")) return id;
    const matches = list.filter((model) => typeof model?.id === "string" && model.id.endsWith(`/${id}`));
    return matches.length === 1 ? matches[0].id : id;
}

/**
 * Effort levels a pinned model can actually use. Mirrors the canvas rule:
 * the model's own `effortOptions` when it declares a non-empty list, otherwise
 * the global allowlist. Used to heal a pinned effort exactly the way a pinned
 * model id is healed, so an effort the model cannot honor never persists.
 */
function effortOptionsForModel(modelId, models) {
    const model = (Array.isArray(models) ? models : []).find((entry) => entry?.id === modelId);
    if (model && Array.isArray(model.effortOptions) && model.effortOptions.length) {
        return model.effortOptions;
    }
    return EFFORT_LEVELS;
}

/**
 * Shallow copy of `routing` with every pinned model id — each role's and each
 * subagent entry's `model` and every `fallback[]` id — resolved against `models`,
 * and every pinned effort healed against the model it belongs to. An empty
 * catalog makes this a strict no-op, so behavior without a live model list is
 * unchanged. Fallback arrays keep their order and their duplicates.
 */
export function normalizeRoutingModels(routing, models) {
    const list = Array.isArray(models) ? models : [];
    if (!routing || typeof routing !== "object" || !list.length) return routing;

    const normalizeEntry = (entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const out = { ...entry };
        if ("model" in out) out.model = resolveModelId(out.model, list);
        if (Array.isArray(out.fallback)) out.fallback = out.fallback.map((id) => resolveModelId(id, list));
        // Heal the reasoning-effort pin the same way the model pin is healed: a
        // value the resolved model cannot honor is dropped so it never round-trips.
        // Workflow roles carry `effort`; subagent entries carry `effortLevel`.
        for (const field of ["effort", "effortLevel"]) {
            if (field in out &&
                (typeof out[field] !== "string" || !effortOptionsForModel(out.model, list).includes(out[field]))) {
                delete out[field];
            }
        }
        return out;
    };

    const next = { ...routing };
    if (routing.roles && typeof routing.roles === "object") {
        next.roles = Object.fromEntries(
            Object.entries(routing.roles).map(([role, entry]) => [role, normalizeEntry(entry)])
        );
    }
    if (routing.subagents && typeof routing.subagents === "object" &&
        routing.subagents.agents && typeof routing.subagents.agents === "object") {
        next.subagents = {
            ...routing.subagents,
            agents: Object.fromEntries(
                Object.entries(routing.subagents.agents).map(([type, entry]) => [type, normalizeEntry(entry)])
            ),
        };
    }
    return next;
}

/**
 * Issue #388: every model pin the routing config carries — each role's and each
 * subagent entry's `model` plus their `fallback[]` ids — checked against the
 * live catalog. Returns `{ where, id }` for pins the catalog cannot confirm,
 * using `resolveOrNull` semantics: an empty catalog confirms nothing (no-op),
 * a provider-prefixed id is always accepted, an ambiguous bare id is invalid.
 */
export function findInvalidModelPins(routing, models) {
    const list = Array.isArray(models) ? models : [];
    if (!routing || typeof routing !== "object" || !list.length) return [];
    const invalid = [];
    const check = (id, where) => {
        if (typeof id !== "string" || !id) return;
        if (resolveOrNull(id, list) === null) invalid.push({ where, id });
    };
    const checkEntry = (entry, base) => {
        if (!entry || typeof entry !== "object") return;
        check(entry.model, `${base}.model`);
        if (Array.isArray(entry.fallback)) {
            entry.fallback.forEach((id, index) => check(id, `${base}.fallback[${index}]`));
        }
    };
    if (routing.roles && typeof routing.roles === "object") {
        for (const [role, entry] of Object.entries(routing.roles)) {
            checkEntry(entry, `roles.${role}`);
        }
    }
    if (routing.subagents && typeof routing.subagents === "object" &&
        routing.subagents.agents && typeof routing.subagents.agents === "object") {
        for (const [type, entry] of Object.entries(routing.subagents.agents)) {
            checkEntry(entry, `subagents.agents.${type}`);
        }
    }
    return invalid;
}

/**
 * Issue #388: refuses a config whose pins the catalog cannot confirm, so a bad
 * id never persists silently — the runtime would otherwise route to a different
 * model than the pin names. The message is shown verbatim by the canvas.
 */
export function assertValidModelPins(routing, models) {
    const invalid = findInvalidModelPins(routing, models);
    if (!invalid.length) return;
    const details = invalid.map(({ where, id }) => `${where} → «${id}»`).join("; ");
    throw new ClientError(`Pin(s) de modelo no confirmados por el catálogo actual: ${details}.`);
}

/** Model ids the policy should steer bulk work away from. */
export function expensiveModelIds(catalog) {
    return catalog
        .flatMap((group) => group.models)
        .filter((model) => EXPENSIVE_TIERS.has(model.tier))
        .map((model) => model.id);
}

export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];

/**
 * How strictly a pinned subagent model is enforced (AgentModelPolicy in the SDK).
 *
 * "required" refuses an explicit model override, so a caller cannot escalate a
 * subagent to a premium model. "preferred" is advisory: the pin is the default
 * but an explicit model wins. Absent means the runtime default applies.
 */
export const MODEL_POLICIES = ["required", "preferred"];

/** Built-in subagent types this extension pins a model for. */
export const BUILTIN_SUBAGENT_TYPES = [
    "explore",
    "task",
    "general-purpose",
    "code-review",
    "research",
    "security-review",
];

export const WORKFLOW_ROLES = ["orchestrate", "plan", "execute", "verify"];
const ROUTED_MODEL_PREFIX = ROUTED_MODEL_PROVIDER_ID ? `${ROUTED_MODEL_PROVIDER_ID}/` : "";
const CHEAP = `${ROUTED_MODEL_PREFIX}qwen3.8-flash`;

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

let defaultCatalogLoader = null;

/** Lets the extension supply the detected catalog, so first-run defaults can be derived from it. */
export function setDefaultCatalogLoader(fn) {
    defaultCatalogLoader = typeof fn === "function" ? fn : null;
}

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

/**
 * The `<model-routing-policy>` lines for an applied router (issue #68): its
 * routes with `when` criteria, so the agent picks by task shape instead of by
 * habit. Routing only takes effect where a model is chosen — delegation
 * boundaries — and the block says so, so nobody expects mid-turn rerouting.
 */
function activeRouterLines(active) {
    if (!active || typeof active !== "object" || !Array.isArray(active.routes) || !active.routes.length) return [];
    const switching = active.switching === "auto" ? "auto" : "manual";
    const lines = [
        `Active router: "${active.displayName || active.name}" (switching: ${switching}).`,
        "Routes of the active router — pick the route whose `when` criterion matches the task; if none matches, keep the role defaults above:",
        ...active.routes.map((route) => {
            const models = Array.isArray(route.models) ? route.models.join(", ") : "(none)";
            const bits = [`- ${route.name}: models ${models}`];
            if (route.effort) bits.push(`(effort: ${route.effort})`);
            if (route.enforcement === "required") bits.push("(required)");
            return bits.join(" ");
        }),
        ...active.routes.filter((route) => route.when).map((route) => `  - ${route.name} when: ${route.when}`),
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
    return lines;
}

/** Human-readable policy injected into the session so the agent routes deliberately. */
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
            `Enforced (modelPolicy=required) for ${enforced.map(({ type }) => type).join(", ")}: ` +
                "spawning one of those subagent types always uses the pinned model, and an explicit model override is refused."
        );
    }
    if (advisory.length) {
        enforcement.push(
            `Advisory (modelPolicy=preferred) for ${advisory.map(({ type }) => type).join(", ")}: ` +
                "the pin is the default, but an explicit model override wins."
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

// Patch keys that must never be written with a computed index: `obj[key] = v`
// with key `__proto__` hits the prototype setter (rewriting the merged object's
// prototype instead of creating a plain property), and `constructor`/`prototype`
// would shadow Object.prototype members on the result. Patches carrying them
// are filtered out (issue #109).
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Field-level merge for one agent entry; a null field unsets it.
 *
 * Used for canvas patches, where a partial entry (say just `model`) must keep
 * the fields it does not mention.
 */
function mergeAgentEntry(current, patch) {
    const merged = { ...current };
    for (const [field, value] of Object.entries(patch ?? {})) {
        if (PROTOTYPE_KEYS.has(field)) continue;
        if (value === null) delete merged[field];
        else if (field === "fallback" && Array.isArray(value)) {
            merged.fallback = value.filter(Boolean);
        } else {
            merged[field] = value;
        }
    }
    return merged;
}

/**
 * `replaceAgentEntries` is for merging a *persisted* file over the defaults: an
 * agent the file mentions wins wholesale, so unsetting a field there is not
 * silently refilled by the default for that same agent.
 */
export function mergeRouting(base, patch, { replaceAgentEntries = false } = {}) {
    if (!patch || typeof patch !== "object") return base;
    const out = {
        version: base.version,
        providerLabels: { ...(base.providerLabels ?? {}) },
        roles: { ...base.roles },
        subagents: {
            ...base.subagents,
            agents: { ...(base.subagents?.agents ?? {}) },
        },
    };
    if (patch.providerLabels && typeof patch.providerLabels === "object") {
        for (const [id, label] of Object.entries(patch.providerLabels)) {
            if (PROTOTYPE_KEYS.has(id)) continue;
            if (label === null) delete out.providerLabels[id];
            else if (typeof label === "string" && label.trim()) out.providerLabels[id] = label.trim();
        }
    }
    for (const role of WORKFLOW_ROLES) {
            if (patch.roles?.[role]) {
                out.roles[role] = { ...out.roles[role], ...patch.roles[role] };
                // Preserve fallback chain as an array of model IDs
                if (Array.isArray(patch.roles[role].fallback)) {
                    out.roles[role].fallback = patch.roles[role].fallback.filter(Boolean);
                } else if (patch.roles[role].fallback === null) {
                    delete out.roles[role].fallback;
                }
            }
        }
    if (patch.subagents?.agents) {
        for (const [type, entry] of Object.entries(patch.subagents.agents)) {
            if (PROTOTYPE_KEYS.has(type)) continue;
            if (entry === null) {
                delete out.subagents.agents[type];
                continue;
            }
            out.subagents.agents[type] = replaceAgentEntries
                ? { ...entry }
                : mergeAgentEntry(out.subagents.agents[type], entry);
        }
    }
    if (Array.isArray(patch.subagents?.disabledSubagents)) {
        out.subagents.disabledSubagents = patch.subagents.disabledSubagents;
    }
    for (const key of ["maxConcurrency", "maxDepth"]) {
        const value = patch.subagents?.[key];
        if (value === null) delete out.subagents[key];
        else if (Number.isInteger(value) && value > 0) out.subagents[key] = value;
    }
    // The applied-router snapshot (issue #68) travels as a whole document:
    // "Aplicar router" writes it, null clears it, and a partial patch is never
    // merged into it so a stale fragment cannot masquerade as the active router.
    if (base.activeRouter) out.activeRouter = base.activeRouter;
    if (patch.activeRouter !== undefined) {
        if (patch.activeRouter === null) delete out.activeRouter;
        else if (patch.activeRouter && typeof patch.activeRouter === "object") out.activeRouter = patch.activeRouter;
    }
    return out;
}

/**
 * Projects the routing config onto the SubagentSettings wire shape.
 * `contextTier: "inherit"` is dropped when absent so the runtime default applies.
 */
export function toSubagentSettings(routing) {
    const agents = {};
    for (const [type, entry] of Object.entries(routing.subagents?.agents ?? {})) {
        if (!entry?.model) continue;
        const wire = { model: entry.model };
        if (entry.effortLevel) wire.effortLevel = entry.effortLevel;
        if (entry.contextTier) wire.contextTier = entry.contextTier;
        if (entry.modelPolicy) wire.modelPolicy = entry.modelPolicy;
        agents[type] = wire;
    }
    const settings = { agents };
    if (Array.isArray(routing.subagents?.disabledSubagents)) {
        settings.disabledSubagents = routing.subagents.disabledSubagents;
    }
    if (Number.isInteger(routing.subagents?.maxConcurrency)) {
        settings.maxConcurrency = routing.subagents.maxConcurrency;
    }
    if (Number.isInteger(routing.subagents?.maxDepth)) {
        settings.maxDepth = routing.subagents.maxDepth;
    }
    return settings;
}

// ============================== Routers (issue #68) ==============================
//
// Router policy lives in core because validation and role mapping are pure
// functions; the on-disk side (load/save/delete/undo of the routers directory)
// is in routing-persistence.mjs.

export const ROUTER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Issue #162 (fuzz): ROUTER_NAME_RE alone lets lowercase Windows device names
 * through — con, prn, aux, nul, com1-com9, lpt1-lpt9. On Windows the name is
 * reserved whatever the extension: writing `nul.json` does not create a file,
 * the bytes are swallowed by the device and readdir never sees the router, so
 * a save would report success while the router silently never exists. The
 * fuzz suite proved it (probe on Windows 11: rename/writeFile to con.json and
 * nul.json both "succeed", the routers directory stays empty). Names used as
 * router filenames must therefore clear the regex AND this list.
 */
export const ROUTER_NAME_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** Whether `name` is safe to reach join(ROUTERS_DIR, `${name}.json`). */
export function isSafeRouterName(name) {
    return ROUTER_NAME_RE.test(name) && !ROUTER_NAME_RESERVED_RE.test(name);
}

/**
 * `JSON.parse` rejects a leading UTF-8 BOM, which PowerShell's Set-Content and
 * several editors happily add. Without this, a perfectly good config file looks
 * corrupt and gets replaced by generated defaults on the next save.
 */
export function parseRouting(raw) {
    return JSON.parse(String(raw).replace(/^\uFEFF/, ""));
}

/**
 * Resolves an id the way resolveModelId does, but reports failure instead of
 * returning the input: null means "the live catalog cannot confirm this id".
 * An empty catalog is a strict no-op (nothing to check against), and a
 * provider-prefixed id is always accepted because remapping it onto another
 * provider's same-named model would change who is billed.
 */
export function resolveOrNull(id, models) {
    if (typeof id !== "string" || !id) return null;
    const list = Array.isArray(models) ? models : [];
    if (!list.length) return id;
    if (list.some((model) => model?.id === id)) return id;
    if (id.includes("/")) return id;
    const matches = list.filter((model) => typeof model?.id === "string" && model.id.endsWith(`/${id}`));
    return matches.length === 1 ? matches[0].id : null;
}

/**
 * Validates and normalizes a router document. Throws with human-readable
 * Spanish messages (the canvas shows them verbatim). `strictModels` decides
 * what an id the catalog cannot confirm means: a save refuses it, a load keeps
 * it as written so a catalog blip does not hide a whole router (the apply step
 * reports unresolved ids instead).
 */
export function normalizeRouterDoc(doc, models = [], { strictModels = true } = {}) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        throw new ClientError("El router debe ser un objeto JSON.");
    }
    if (doc.version !== undefined && doc.version !== 1) {
        throw new ClientError("El router debe tener version: 1.");
    }
    const name = typeof doc.name === "string" ? doc.name.trim() : "";
    // isSafeRouterName, not the bare regex: the name becomes a filename
    // (issue #162 — lowercase Windows device names pass the regex).
    if (!isSafeRouterName(name)) {
        throw new ClientError(
            "Nombre de router inválido: 1-64 caracteres en minúsculas (letras, dígitos y guiones), empezando por letra o dígito."
        );
    }
    const switching = doc.switching === undefined ? "manual" : doc.switching;
    if (switching !== "auto" && switching !== "manual") {
        throw new ClientError(`El router «${name}»: switching debe ser "auto" o "manual".`);
    }
    if (!Array.isArray(doc.routes) || !doc.routes.length) {
        throw new ClientError(`El router «${name}» necesita al menos una ruta.`);
    }
    const list = Array.isArray(models) ? models : [];
    const seen = new Set();
    const routes = doc.routes.map((route, index) => {
        if (!route || typeof route !== "object" || Array.isArray(route)) {
            throw new ClientError(`El router «${name}»: la ruta #${index + 1} debe ser un objeto.`);
        }
        const routeName = typeof route.name === "string" ? route.name.trim() : "";
        if (!ROUTER_NAME_RE.test(routeName)) {
            throw new ClientError(
                `El router «${name}»: nombre de ruta inválido en la ruta #${index + 1}; usa el mismo formato que el nombre del router.`
            );
        }
        if (seen.has(routeName)) {
            throw new ClientError(`El router «${name}»: nombre de ruta duplicado «${routeName}».`);
        }
        seen.add(routeName);
        if (!Array.isArray(route.models) || !route.models.length) {
            throw new ClientError(`El router «${name}»: la ruta «${routeName}» necesita al menos un modelo.`);
        }
        const modelIds = [];
        for (const raw of route.models) {
            if (typeof raw !== "string" || !raw.trim()) {
                throw new ClientError(`El router «${name}»: la ruta «${routeName}» tiene un modelo vacío o no textual.`);
            }
            const id = raw.trim();
            const resolved = resolveOrNull(id, list);
            if (resolved === null) {
                if (strictModels && list.length) {
                    throw new ClientError(
                        `El router «${name}»: el modelo «${id}» de la ruta «${routeName}» no se resuelve contra el catálogo actual.`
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
                `El router «${name}»: effort inválido «${effort}» en la ruta «${routeName}»; usa ${EFFORT_LEVELS.join(", ")}.`
            );
        }
        const enforcement = route.enforcement === undefined ? "preferred" : route.enforcement;
        if (!MODEL_POLICIES.includes(enforcement)) {
            throw new ClientError(
                `El router «${name}»: enforcement debe ser "preferred" o "required" en la ruta «${routeName}».`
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
    return out;
}

/**
 * Keyword hints that map a route (by name, `when` or `guidance`) onto a
 * workflow role when a router is applied. Matching is deliberately loose: the
 * first route matching a role wins, and a role with no matching route keeps
 * its current pin.
 */
const ROLE_ROUTE_HINTS = {
    verify: /verif|review|test|check|comprob|valid/i,
    plan: /architect|design|reason|analy|planif|plan|estrateg/i,
    orchestrate: /orchestr|coordinat|descompos|decompos|deleg/i,
    execute: /quick|simple|edit|doc|rename|bulk|mechanic|implement|code|execut|refactor|trivial/i,
};

/**
 * Builds the routing.json patch that applies a router: role pins from the
 * matched routes plus the router definition snapshot as routing.activeRouter.
 *
 * A role whose route contains any id the live catalog cannot confirm is left
 * unpinned and the ids are reported in `unresolved` — the extension never
 * substitutes a different model for one that does not resolve.
 */
export function applyRouterPatch(router, catalog = []) {
    if (!router || typeof router !== "object" || !Array.isArray(router.routes) || !router.routes.length) {
        throw new ClientError("El router no tiene rutas válidas que aplicar.");
    }
    const models = modelsFromCatalog(catalog);
    const roles = {};
    const matched = {};
    const unresolved = [];
    for (const role of WORKFLOW_ROLES) {
        const hint = ROLE_ROUTE_HINTS[role];
        const route = router.routes.find(
            (entry) =>
                hint.test(entry.name) ||
                (typeof entry.when === "string" && hint.test(entry.when)) ||
                (typeof entry.guidance === "string" && hint.test(entry.guidance))
        );
        if (!route) continue;
        const resolved = route.models.map((id) => resolveOrNull(id, models));
        const missing = route.models.filter((id, index) => resolved[index] === null);
        if (missing.length) {
            unresolved.push(...missing);
            continue;
        }
        roles[role] = { model: resolved[0], ...(route.effort ? { effort: route.effort } : {}) };
        matched[role] = route.name;
    }
    const activeRouter = {
        name: router.name,
        ...(router.displayName ? { displayName: router.displayName } : {}),
        switching: router.switching === "auto" ? "auto" : "manual",
        routes: router.routes.map((route) => ({
            name: route.name,
            models: [...route.models],
            ...(route.effort ? { effort: route.effort } : {}),
            ...(route.when ? { when: route.when } : {}),
            ...(route.guidance ? { guidance: route.guidance } : {}),
            enforcement: route.enforcement === "required" ? "required" : "preferred",
        })),
    };
    return { patch: { roles, activeRouter }, unresolved, matched };
}

/** The prompt the cheap decider model receives to pick one route for a task. */
export function routerDecidePrompt(router, task, stage = "task") {
    const routeLines = (Array.isArray(router?.routes) ? router.routes : [])
        .map((route) => {
            const bits = [`- ${route.name}: models ${(route.models ?? []).join(", ")}`];
            if (route.when) bits.push(`when: ${route.when}`);
            if (route.guidance) bits.push(`guidance: ${route.guidance}`);
            return bits.join("; ");
        })
        .join("\n");
    return [
        "You are the routing decider for the Model Router extension.",
        "Pick exactly ONE route that best fits the work described, using each route's `when` criterion.",
        "Prefer the cheaper route unless the task clearly needs more capability.",
        'Return only a JSON object, no prose: {"route": "<route name>", "reason": "<one short sentence>"}.',
        "",
        `Router "${router?.name ?? ""}" routes:`,
        routeLines,
        "",
        `Stage: ${stage}`,
        `Task: ${task}`,
    ].join("\n");
}

/**
 * Parses the decider's strict-JSON answer. Tolerates code fences and prose
 * around the object and matches route names case-insensitively; anything that
 * does not name a real route returns null, so callers keep their default model
 * instead of guessing.
 */
export function parseRouteDecision(text, router) {
    if (!router || !Array.isArray(router.routes) || !router.routes.length) return null;
    const raw =
        typeof text === "string" ? text : text === null || text === undefined ? "" : JSON.stringify(text);
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    let payload;
    try {
        payload = JSON.parse(raw.slice(start, end + 1));
    } catch {
        return null;
    }
    if (!payload || typeof payload.route !== "string") return null;
    const wanted = payload.route.trim().toLowerCase();
    if (!wanted) return null;
    const route =
        router.routes.find((entry) => entry.name.toLowerCase() === wanted) ??
        router.routes.find((entry) => wanted.includes(entry.name.toLowerCase()));
    if (!route) return null;
    return {
        route: route.name,
        model: typeof route.models?.[0] === "string" ? route.models[0] : null,
        effort: typeof route.effort === "string" ? route.effort : null,
        reason: typeof payload.reason === "string" ? payload.reason.trim() : "",
    };
}

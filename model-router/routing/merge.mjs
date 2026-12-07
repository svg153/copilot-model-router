// Config merge logic and wire projection.
// Issue #445: extracted from routing-core.mjs.

import { WORKFLOW_ROLES } from "./constants.mjs";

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
 *
 * @param {import("./types.mjs").SubagentPin} current
 * @param {Record<string, any> | null | undefined} patch - a null field unsets it.
 * @returns {import("./types.mjs").SubagentPin}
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
 *
 * @param {import("./types.mjs").RoutingConfig} base - the config being patched.
 * @param {Partial<import("./types.mjs").RoutingConfig> | null | undefined} patch
 * @param {{ replaceAgentEntries?: boolean }} [opts]
 * @returns {import("./types.mjs").RoutingConfig} the merged config (a new object; `base` is untouched).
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
 *
 * @param {import("./types.mjs").RoutingConfig} routing
 * @returns {import("./types.mjs").SubagentSettings}
 */
export function toSubagentSettings(routing) {
    /** @type {Record<string, import("./types.mjs").SubagentWireEntry>} */
    const agents = {};
    for (const [type, entry] of Object.entries(routing.subagents?.agents ?? {})) {
        if (!entry?.model) continue;
        const wire = /** @type {import("./types.mjs").SubagentWireEntry} */ ({ model: entry.model });
        if (entry.effortLevel) wire.effortLevel = entry.effortLevel;
        if (entry.contextTier) wire.contextTier = entry.contextTier;
        if (entry.modelPolicy) wire.modelPolicy = entry.modelPolicy;
        agents[type] = wire;
    }
    /** @type {import("./types.mjs").SubagentSettings} */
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

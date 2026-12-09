// Shared JSDoc typedefs for the routing/ and persistence/ domains (issue #499).
//
// Documentation-only module: it holds no runtime logic and is never imported at
// runtime — other modules reference these types from JSDoc via
// `import("./types.mjs").X` (or `../routing/types.mjs` from persistence/), which
// is what `npm run typecheck` (tsc --noEmit, checkJs) consumes. Keeping the
// shapes in one place means routing.json, the catalog and the routers directory
// are described once and drift cannot split the two domains apart.

/**
 * Model id as the runtime reports it: `model` for GitHub-hosted models,
 * `provider/model` for BYOK providers.
 * @typedef {string} ModelId
 */

/** Reasoning-effort levels the runtime accepts (mirrors EFFORT_LEVELS). */
/** @typedef {"none" | "low" | "medium" | "high" | "xhigh" | "max"} EffortLevel */

/** How strictly a pinned model is enforced (AgentModelPolicy in the SDK). */
/** @typedef {"required" | "preferred"} ModelPolicy */

/** The four workflow stages a router can pin. */
/** @typedef {"orchestrate" | "plan" | "execute" | "verify"} WorkflowRole */

/** Price tier the runtime reports for GitHub-hosted models. */
/** @typedef {"low" | "medium" | "high" | "very_high"} PriceTier */

/**
 * One model of the normalized catalog (the shape `normalizeCatalog` produces;
 * enrichment.mjs may add vendor/price/benchmark fields on top).
 * @typedef {Object} CatalogModel
 * @property {ModelId} id
 * @property {string} label
 * @property {string | null} [vendor]
 * @property {string} [tier]
 * @property {boolean} [external]
 * @property {string[]} [effortOptions] - effort levels the model itself declares it supports.
 */

/**
 * One provider group of the catalog (the shape the canvas renders).
 * @typedef {Object} CatalogProvider
 * @property {string} id
 * @property {string} label
 * @property {number} ordering
 * @property {CatalogModel[]} models
 */

/**
 * Model pin of one workflow role inside routing.json.
 * @typedef {Object} RolePin
 * @property {ModelId} model
 * @property {EffortLevel} [effort]
 * @property {ModelId[]} [fallback] - permission chain shown as policy prose, not an automatic retry.
 */

/**
 * The complete routing.json document (what loadRouting/mergeRouting/saveRouting
 * exchange): role pins, subagent pins and the applied-router snapshot.
 * @typedef {Object} RoutingConfig
 * @property {number} [version] - schema version carried by routing.json.
 * @property {Record<string, string>} [providerLabels] - provider id → display label overrides.
 * @property {Record<string, RolePin>} roles
 * @property {{ agents: Record<string, SubagentPin>, disabledSubagents?: string[], maxConcurrency?: number, maxDepth?: number }} [subagents]
 * @property {RouterDoc} [activeRouter] - snapshot of the router applied last (issue #68).
 */

/**
 * Model pin of one subagent type inside routing.json.
 * @typedef {Object} SubagentPin
 * @property {ModelId} model
 * @property {EffortLevel} [effortLevel]
 * @property {string} [contextTier]
 * @property {ModelPolicy} [modelPolicy]
 * @property {ModelId[]} [fallback]
 */

/**
 * Per-agent entry of the SubagentSettings wire shape (no `fallback`: the wire
 * projection drops it, it is canvas/policy-only).
 * @typedef {Object} SubagentWireEntry
 * @property {ModelId} model
 * @property {EffortLevel} [effortLevel]
 * @property {string} [contextTier]
 * @property {ModelPolicy} [modelPolicy]
 */

/**
 * Wire shape sent through session.rpc.tools.updateSubagentSettings
 * (the projection `toSubagentSettings` produces).
 * @typedef {Object} SubagentSettings
 * @property {Record<string, SubagentWireEntry>} agents
 * @property {string[]} [disabledSubagents]
 * @property {number} [maxConcurrency]
 * @property {number} [maxDepth]
 */

/**
 * One route of a router document (routers/*.json, issue #68).
 * @typedef {Object} RouterRoute
 * @property {string} name
 * @property {ModelId[]} models
 * @property {EffortLevel} [effort]
 * @property {string} [when] - loose keyword criterion the role hints match on.
 * @property {string} [guidance]
 * @property {"required" | "preferred"} [enforcement]
 */

/**
 * A router definition document: named routes plus how switching happens.
 * @typedef {Object} RouterDoc
 * @property {string} name
 * @property {string} [displayName]
 * @property {"auto" | "manual"} [switching]
 * @property {RouterRoute[]} routes
 * @property {number} [priority] - explicit list order written by the routers-tab
 * reorder buttons (issue #746); routers without it sort after prioritized ones.
 * @property {ModelId[]} [fallbackOrder] - opt-in failover chain (issue #838):
 * on a 5xx/timeout from a pinned provider the router retries once with the
 * first alternate; absent or empty means no failover.
 */

/**
 * The parsed answer of the cheap decider model (`parseRouteDecision`).
 * @typedef {Object} RouteDecision
 * @property {string} route - the matched route name.
 * @property {ModelId | null} model - the route's first model, when string-typed.
 * @property {EffortLevel | null} effort
 * @property {string} reason
 */

/**
 * A model pin the live catalog cannot confirm (`findInvalidModelPins`).
 * @typedef {Object} InvalidModelPin
 * @property {string} where - dotted path inside the routing config, e.g. `roles.plan.model`.
 * @property {string} id - the unconfirmed model id.
 */

/** Result of `applyRouterPatch`: the routing.json patch plus what it could not resolve. */
/**
 * @typedef {Object} RouterPatchResult
 * @property {{ roles: Record<string, RolePin>; activeRouter: RouterDoc }} patch
 * @property {ModelId[]} unresolved - ids the live catalog could not confirm (their role stays unpinned).
 * @property {Record<string, string>} matched - role → route name that produced the pin.
 */

/**
 * { filename: raw content } map every persistence reader produces
 * (readRouterFiles and friends).
 * @typedef {Record<string, string>} RouterFiles
 */

/**
 * One level of the bounded routers undo stack (routers.bak/undo-N, issue #166).
 * The legacy pre-#166 flat backup is level 0 and reads in place.
 * @typedef {Object} UndoLevel
 * @property {number} id
 * @property {string} dir
 * @property {boolean} legacy - true for the flat pre-#166 backup.
 * @property {string} kind - mutation the level snapshots (e.g. "save", "rename").
 * @property {string} timestamp - ISO time the snapshot was taken ("" when unknown).
 * @property {string} revision - content fingerprint the restore reproduces.
 */

/** Level metadata as `routersUndoStack` reports it (the level without its dir). */
/**
 * @typedef {Object} UndoLevelView
 * @property {number} id
 * @property {boolean} legacy
 * @property {string} kind
 * @property {string} timestamp
 * @property {string} revision
 */

/**
 * Write-ahead rename journal record (routers/.rename-* sidecar, issue #180).
 * @typedef {Object} RenameJournal
 * @property {string} from - old router name.
 * @property {string} to - new router name.
 * @property {string} content - staged bytes for the new name.
 * @property {string | null} previous - bytes the old name held before the rename (null = create-only).
 */

export {};

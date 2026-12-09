// Routing facade (issue #84): the public API of the model router, split into
// three modules but re-exported from here so every existing consumer keeps
// importing from ./routing.mjs.
//
//   routing-core.mjs         — pure logic: catalog, id healing, defaults, policy
//                              prose, merge, wire projection, router validation
//   routing-persistence.mjs  — all disk IO: routing.json load/save/reset/undo/
//                              revisions and the routers directory
//   routing-diagnostics.mjs  — the catalog availability table
//
// The export list below is the contract; behavior is unchanged.

export {
    ClientError,
    COPILOT_HOME,
    PRICE_TIERS,
    EXPENSIVE_TIERS,
    EXTERNAL_PROVIDER_ID,
    EXTERNAL_PROVIDER_LABEL,
    DEFAULT_PROVIDER_LABELS,
    fallbackProviderLabel,
    FALLBACK_MODELS,
    buildFallbackCatalog,
    normalizeCatalog,
    resolveModelId,
    normalizeRoutingModels,
    findInvalidModelPins,
    assertValidModelPins,
    expensiveModelIds,
    EFFORT_LEVELS,
    MODEL_POLICIES,
    BUILTIN_SUBAGENT_TYPES,
    WORKFLOW_ROLES,
    DEFAULT_ROUTING,
    setDefaultCatalogLoader,
    defaultRoutingFor,
    policyProse,
    toSubagentSettings,
    resolveOrNull,
    normalizeRouterDoc,
    applyRouterPatch,
    routerDecidePrompt,
    parseRouteDecision,
    simulateRouteDecision,
        parseDisabledProviders,
        readDisabledProviders,
        applyProviderKillSwitch,
    isSafeRouterName,
        parseFallbackOrder,
        isFailoverableError,
        runWithFailover,
        createFailoverRunner,
        findRouterDrift,
    isNormalizationCacheEnabled,
    setNormalizationCacheTtl,
    clearNormalizationCache,
    normalizationCacheStats,
} from "./routing-core.mjs";

export {
    ARTIFACT_DIR,
    ROUTING_FILE,
    ROUTING_BAK_FILE,
    ROUTERS_DIR,
    ROUTERS_BAK_DIR,
    loadRouting,
    saveRouting,
    writeRoutingDocument,
    resetInvalidPinWarnings,
    resetRouting,
    defaultsRouting,
    routingRevision,
    undoRouting,
    loadRouters,
    checkRouterDrift,
    resetRouterDriftCache,
    ROUTER_DRIFT_TTL_MS,
    routersRevision,
    routersUndoDepth,
    routersUndoStack,
    saveRouter,
    deleteRouter,
    undoRouters,
    reconcileRouters,
    gcOrphanedTmpFiles,
    withRoutingLock,
    ROUTING_LOCK_FILE,
} from "./routing-persistence.mjs";

export { catalogDiagnostics } from "./routing-diagnostics.mjs";

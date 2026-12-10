# Routing / Enrutado

> Bilingual reference (ES/EN) — routing domain modules.
> Referencia bilingüe (ES/EN) — módulos de dominio de enrutado.

Part of [`docs/architecture.md`](../architecture.md).

---

## `model-router/routing-core.mjs` + `model-router/routing/` — routing core / núcleo de enrutado (issue #445)

- `routing-core.mjs` es una fachada que re-exporta todos los módulos de dominio
  bajo `routing/`, manteniendo los mismos 49 nombres públicos y la función
  `normalizeRouterDoc` (pintada en disco por `client-error-contract.test.mjs`).
- `routing/errors.mjs` — clase `ClientError` (30 líneas).
- `routing/constants.mjs` — constantes globales: COPILOT_HOME, PRICE_TIERS,
  EFFORT_LEVELS, MODEL_POLICIES, WORKFLOW_ROLES, BUILTIN_SUBAGENT_TYPES,
  DEFAULT_PROVIDER_LABELS, EXTERNAL_PROVIDER_* (70 líneas).
- `routing/catalog.mjs` — `buildFallbackCatalog`, `normalizeCatalog`,
  `modelsFromCatalog`, `expensiveModelIds`, `fallbackProviderLabel`, FALLBACK_MODELS (130 líneas).
- `routing/resolution.mjs` — `resolveModelId`, `normalizeRoutingModels`
  (con caché in-process TTL por par de referencias `routing`+`models`, issue
  #894; se desactiva con `COPILOT_ROUTING_NORMALIZE_CACHE=0`),
  `findInvalidModelPins`, `assertValidModelPins`, `resolveOrNull`.
- `routing/defaults.mjs` — `setDefaultCatalogLoader`, `defaultRoutingFor`,
  `detectedCatalog` (90 líneas).
- `routing/policy.mjs` — `activeRouterLines`, `policyProse` (90 líneas).
- `routing/merge.mjs` — `mergeRouting`, `mergeAgentEntry`, `toSubagentSettings` (110 líneas).
- `routing/routers.mjs` — `applyRouterPatch`, `parseRouting`, `routerDecidePrompt`,
  `parseRouteDecision`, `isSafeRouterName`, `ROUTER_NAME_RE` (140 líneas).
- Las rutas de importación entre módulos de dominio usan `../errors.mjs`, `../constants.mjs`,
  etc. Los consumidores externos (persistence, diagnostics, server) siguen importando
  exclusivamente de `routing-core.mjs` o `routing.mjs`; no se rompen consumidores.

EN: `routing-core.mjs` is a facade that re-exports all domain modules under
`routing/`, keeping the same 49 public names and the `normalizeRouterDoc`
function (painted to disk by `client-error-contract.test.mjs`). Import paths
between domain modules use `../errors.mjs`, `../constants.mjs`, etc. External
consumers (persistence, diagnostics, server) keep importing exclusively from
`routing-core.mjs` or `routing.mjs`; no consumers break.
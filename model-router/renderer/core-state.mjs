// State fragment of client-core.mjs "core" section (issue #448). Boot variables shared by every tab.
// It is concatenated verbatim by client-core.mjs so the golden-pinned
// CLIENT_CORE bytes stay identical.
export const CORE_STATE = String.raw`var state = JSON.parse(JSON.stringify(BOOT.routing));
// Last value known to be on disk, and its content fingerprint. The review
// modal diffs against savedRouting; saves echo routingRevision so the server
// can detect that another window wrote first (HTTP 412).
var savedRouting = JSON.parse(JSON.stringify(state));
var routingRevision = BOOT.routingRevision || "absent";
// Router definitions and their directory fingerprint (issue #68).
var routers = BOOT.routers || [];
var routersRevision = BOOT.routersRevision || "absent";
// Pending undos: depth of the routers snapshot stack (issue #166).
var routersUndos = Number(BOOT.routersUndos) || 0;
function cloneConfig(value) { return JSON.parse(JSON.stringify(value)); }
var ROUTER_TOKEN = BOOT.routerToken || "";
// Failover trail of the last routing result surfaced on the canvas (issue
// #877); null when the server has not reported one — the «Failover trail»
// section then shows "n/a" rows instead of breaking the layout.
var failoverTrail = BOOT.failoverTrail && typeof BOOT.failoverTrail === "object" ? BOOT.failoverTrail : null;
// Router health panel data (issue #890, split on demand in issue #920): the
// drift report from GET /routers/drift and the metrics snapshot from
// GET /routers/metrics, pulled on demand by loadRouterHealth() (Routers tab
// activation + «Refresh data» only, never the routerDecide hot path). null
// until the first successful fetch — the panel then shows "n/a" rows instead
// of breaking the layout.
var routerHealthDrift = null;
var routerHealthMetrics = null;
// Router history panel data (issue #915, split on demand in issue #920): the
// persisted decision log from GET /routers/history (token-guarded), pulled on
// demand by loadRouterHistory() («Actualizar historial» + after every
// restore, never the routerDecide hot path). null until the first successful
// fetch — the panel then shows its empty state.
var routerHistory = null;
var catalogSnapshot = BOOT.catalog || {};
var catalogDiagnostics = BOOT.catalogDiagnostics || {};
var catalog = catalogGroups(catalogSnapshot);
var benchRows = (BOOT.benchmarks && BOOT.benchmarks.rows) || [];
var benchMeta = (BOOT.benchmarks && BOOT.benchmarks.meta) || null;
var benchSource = (BOOT.benchmarks && BOOT.benchmarks.source) || "none";
var repoUrl = (BOOT.benchmarks && BOOT.benchmarks.repoUrl) || "";
var snapshotUrl = (BOOT.benchmarks && BOOT.benchmarks.snapshotUrl) || "";
var effortLevels = BOOT.effortLevels || [];
var subagentTypes = BOOT.subagentTypes || [];
var modelPolicies = BOOT.modelPolicies || [];
var dirty = false;
var selectedId = null;
var benchSort = { key: "total", dir: -1 };
// Which models the recommendations, the chart and the 3D view are allowed to
// use. "picked" is keyed by the snapshot's normalised id and null means "all".
// "search" is a free-text filter applied to the catalog table (case-insensitive
// match over model id, label, and vendor).
var filters = { provider: "all", picked: null, search: "" };
// Colapso de la barra de modelos: con catálogos grandes empieza cerrada y el
// botón «Mostrar los N modelos» la abre. Se vuelve a cerrar al cambiar de proveedor.
var modelFilterExpanded = false;
// The leaderboard carries every model the public benchmark scored, most of
// which you cannot pick. The table and the 3D map open on your own models; the
// toggle widens both to the full field for context.
var onlyMine = true;

// 3D-only filters, so the map can be narrowed without touching the tables.
var sceneVendors = null;      // null = every vendor; otherwise a set of names
var sceneShowUnpriced = true; // hollow spheres sitting in the side lane
var sceneShowEstimated = true; // rows whose note was inferred from the family

var SVG_NS = "http://www.w3.org/2000/svg";

`;

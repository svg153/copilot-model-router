// Issue #920: on-demand «Salud» panel chunk, split out of the eager inline
// entry (the render functions lived in renderer/client-routing.mjs and the
// data loader in renderer/client-actions.mjs). The loopback server serves
// this string at /panels/health.js and the eager loader injects it the first
// time the Routers tab activates, so the health bucket no longer fattens
// first paint. Same pattern as the other client sections: plain function
// declarations in the shared script scope, strings only, missing data as
// «n/a», rows via el()/textContent — never innerHTML.
//
// Depends on eager globals that must exist before the chunk lands: state,
// failoverTrail, failoverTrailParts, L, routerHealthDrift,
// routerHealthMetrics, ROUTER_TOKEN, fetch.
export const CLIENT_HEALTH = String.raw`/**
 * Panel «Salud» de routers (issue #890): drift de los routers guardados
 * (GET /routers/drift), pins activos (estado local), último trail de failover
 * (BOOT.failoverTrail, reutiliza el contrato de #877) y métricas
 * (GET /routers/metrics). El contrato puro vive en
 * renderer/router-health.mjs y se refleja aquí inline con el mismo patrón:
 * solo cadenas, datos ausentes como «n/a» y filas vía el()/textContent —
 * nunca innerHTML.
 */
function routerHealthPins() {
  var pins = [];
  var roles = state.roles || {};
  ["orchestrate", "plan", "execute", "verify"].forEach(function (role) {
    var m = roles[role] && typeof roles[role].model === "string" ? roles[role].model.trim() : "";
    if (m) pins.push(role + ": " + m);
  });
  var agents = (state.subagents && state.subagents.agents) || {};
  Object.keys(agents).forEach(function (type) {
    var m = agents[type] && typeof agents[type].model === "string" ? agents[type].model.trim() : "";
    if (m) pins.push(type + ": " + m);
  });
  return pins;
}

function routerHealthDriftText(drift) {
  var na = "n/a";
  if (!drift || typeof drift !== "object" || Array.isArray(drift)) return na;
  if (drift.checked !== true) return L("sin comprobar (catálogo vacío)", "unchecked (empty catalog)");
  var stale = Array.isArray(drift.stale) ? drift.stale : [];
  if (!stale.length) return L("sin ids obsoletos", "no stale ids");
  var parts = [];
  stale.forEach(function (report) {
    if (!report || typeof report !== "object" || Array.isArray(report)) return;
    var name = typeof report.name === "string" && report.name.trim() ? report.name.trim() : "?";
    var ids = [];
    (Array.isArray(report.staleIds) ? report.staleIds : []).forEach(function (entry) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      if (typeof entry.id === "string" && entry.id.trim()) {
        ids.push(entry.id.trim() + (entry.reason === "unknown" || entry.reason === "ambiguous" ? " (" + entry.reason + ")" : ""));
      }
    });
    parts.push(ids.length ? name + ": " + ids.join(", ") : name);
  });
  return parts.length ? parts.join(" · ") : L("sin ids obsoletos", "no stale ids");
}

function routerHealthMetricsText(metrics) {
  var na = "n/a";
  var snapshot = metrics && typeof metrics === "object" && !Array.isArray(metrics) ? metrics : {};
  var inner = snapshot.metrics && typeof snapshot.metrics === "object" && !Array.isArray(snapshot.metrics) ? snapshot.metrics : {};
  var totals = inner.totals && typeof inner.totals === "object" && !Array.isArray(inner.totals) ? inner.totals : null;
  if (!totals) return na;
  function count(kind) { return Number.isInteger(totals[kind]) && totals[kind] >= 0 ? totals[kind] : 0; }
  var routerCount = inner.routers && typeof inner.routers === "object" && !Array.isArray(inner.routers) ? Object.keys(inner.routers).length : 0;
  return L(
    "aplicar OK: " + count("applyOk") + " · fallo al aplicar: " + count("applyFail") + " · importar OK: " + count("importOk") + " · deshacer OK: " + count("undoOk") + " · routers: " + routerCount,
    "apply OK: " + count("applyOk") + " · apply fail: " + count("applyFail") + " · import OK: " + count("importOk") + " · undo OK: " + count("undoOk") + " · routers: " + routerCount
  );
}

function routerHealthTrailText(raw) {
  var na = "n/a";
  var parts = failoverTrailParts(raw);
  return [
    L("Servido por", "Served by") + ": " + (parts.servedBy === null ? na : parts.servedBy),
    L("Fallback usado", "Fallback used") + ": " + (parts.fallbackUsed === null ? na : (parts.fallbackUsed ? L("sí", "yes") : L("no", "no"))),
    L("Intentos", "Attempts") + ": " + (parts.attempts === null ? na : parts.attempts.map(function (a) { return a.model + ": " + a.outcome; }).join(", "))
  ].join(" · ");
}

function renderRouterHealth() {
  // Issue #938 (a11y wave 2): el refresco del panel se anuncia en una región
  // polite (no interrumpe al lector de pantalla).
  // Issue #964 (a11y wave 3): el panel pasa de un <dl> dt/dd a una tabla
  // semántica — <caption> bilingüe como nombre accesible, un th scope="row"
  // por fila (encabezado asociado a su celda) y aria-describedby apuntando al
  // párrafo de contexto (#routerHealthDesc). Las filas son datos estáticos,
  // sin acciones ni foco propio, así que no llevan tabindex/roving focus:
  // la navegación por teclado no aporta aquí (spec del issue, punto 3).
  // Todo el DOM se construye con el()/textContent — nunca innerHTML.
  var host = document.getElementById("routerHealth");
  if (host) host.setAttribute("aria-live", "polite");
  if (!host) return;
  var pins = routerHealthPins();
  var entries = [
    [L("Drift de routers", "Router drift"), routerHealthDriftText(routerHealthDrift)],
    [L("Pins activos", "Active pins"), pins.length ? pins.join(", ") : L("(sin pins)", "(no pins)")],
    [L("Último failover", "Last failover"), routerHealthTrailText(failoverTrail)],
    [L("Métricas", "Metrics"), routerHealthMetricsText(routerHealthMetrics)]
  ];
  var rows = entries.map(function (pair) {
    return el("tr", null, [
      el("th", { textContent: pair[0], attrs: { scope: "row" } }),
      el("td", { textContent: pair[1] })
    ]);
  });
  var table = el("table", {
    className: "health-table",
    attrs: { "aria-describedby": "routerHealthDesc" }
  }, [
    el("caption", { textContent: L("Salud de routers", "Router health") }),
    el("tbody", null, rows)
  ]);
  host.replaceChildren();
  host.append(table);
}

/**
 * Issue #890: pulls the health panel data from the existing endpoints —
 * GET /routers/drift (token-free, TTL-cached server-side) and
 * GET /routers/metrics (token-guarded with the BOOT router token). On-demand
 * only (Routers tab open + «Refresh data»); never from the routerDecide hot
 * path. Any failure degrades to the «n/a» empty state instead of breaking the
 * canvas.
 */
async function loadRouterHealth() {
  try {
    var driftResponse = await fetch("/routers/drift");
    routerHealthDrift = driftResponse.ok ? await driftResponse.json() : null;
  } catch (_) {
    routerHealthDrift = null;
  }
  try {
    var metricsResponse = await fetch("/routers/metrics", { headers: { "X-Router-Token": ROUTER_TOKEN } });
    routerHealthMetrics = metricsResponse.ok ? await metricsResponse.json() : null;
  } catch (_) {
    routerHealthMetrics = null;
  }
  renderRouterHealth();
}
`;

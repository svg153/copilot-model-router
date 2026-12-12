// Issue #943: on-demand «Comparar modelos» chunk (cost/latency comparator),
// split out of the eager inline entry like the health/history chunks (#920).
// The loopback server serves this string at /panels/compare.js and the eager
// loader injects it the first time the Bench tab activates, so the comparator
// never fattens first paint. The pure server-side contract lives in
// compare.mjs and is mirrored here: sortable table with the same chrome as
// the bench table (#914), strings only, missing data as «n/d», rows via
// el()/textContent — never innerHTML. Latency comes from the opt-in probe of
// #919: while it is off every row shows «n/d» in the latency column.
//
// Depends on eager globals that must exist before the chunk lands: L, el,
// clear, money, num, vendorColor, ROUTER_TOKEN, fetch, document.
export const CLIENT_COMPARE = String.raw`/**
 * Panel «Comparar modelos» (issue #943): coste/latencia de todos los modelos
 * del catálogo en una tabla ordenable (GET /compare/models, misma sonda de
 * latencia opt-in de #919 que alimenta el trail de failover). Solo cadenas,
 * datos ausentes como «n/d» y filas vía el()/textContent — nunca innerHTML.
 */
var compareRows = null;
var compareSort = { key: "label", dir: 1 };

function compareValue(row, key) {
  if (key === "label") return row.label;
  if (key === "vendor") return row.vendor || "";
  if (key === "costInput") return row.cost && typeof row.cost.input === "number" ? row.cost.input : null;
  if (key === "costOutput") return row.cost && typeof row.cost.output === "number" ? row.cost.output : null;
  if (key === "latencyMs") return typeof row.latencyMs === "number" && isFinite(row.latencyMs) ? row.latencyMs : null;
  // Issue #961: trend column sorts by the mean latency of the persisted
  // probe ring (compare.mjs buildLatencyTrend); null = no samples («n/d»).
  if (key === "trend") return row.trend && typeof row.trend.avg === "number" && isFinite(row.trend.avg) ? row.trend.avg : null;
  return null;
}

function compareSorted() {
  var rows = Array.isArray(compareRows) ? compareRows.slice() : [];
  rows.sort(function (a, b) {
    var av = compareValue(a, compareSort.key), bv = compareValue(b, compareSort.key);
    if (typeof av === "string" || typeof bv === "string") {
      return String(av || "").localeCompare(String(bv || "")) * compareSort.dir;
    }
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return (av - bv) * compareSort.dir;
  });
  return rows;
}

// Issue #979: text sparkline of the persisted probe ring tail (trend.recent,
// oldest-first). Maps each sample onto the eight-block ramp between the
// window min and max; flat windows use the middle block. Numbers only — no
// innerHTML, no extra network calls. Fewer than two samples = no sparkline.
var COMPARE_SPARK_BLOCKS = "▁▂▃▄▅▆▇█";

function compareSparkline(values) {
  var list = Array.isArray(values) ? values.filter(function (v) { return typeof v === "number" && isFinite(v); }) : [];
  if (list.length < 2) return "";
  var min = list[0];
  var max = list[0];
  list.forEach(function (v) { if (v < min) min = v; if (v > max) max = v; });
  var span = max - min;
  var top = COMPARE_SPARK_BLOCKS.length - 1;
  var out = "";
  list.forEach(function (v) {
    out += COMPARE_SPARK_BLOCKS.charAt(span === 0 ? 3 : Math.round(((v - min) / span) * top));
  });
  return out;
}

function renderCompareTable() {
  var table = clear("compareTable");
  var wrap = document.getElementById("compareWrap");
  var meta = document.getElementById("compareMeta");
  if (!table || !wrap || !meta) return;
  // Issue #993 (wave 5): la tabla se anuncia con nombre accesible; los th ya
  // aportan role=button/tabindex/aria-sort (#962) y el foco tras reordenar.
  table.setAttribute("aria-label", L("Comparativa de modelos por coste y latencia",
    "Model comparison by cost and latency"));
  if (!Array.isArray(compareRows) || !compareRows.length) {
    wrap.hidden = true;
    meta.hidden = false;
    meta.textContent = L("El comparador no está disponible ahora mismo; vuelve a intentarlo más tarde.",
                         "The comparator is unavailable right now; try again later.");
    return;
  }
  wrap.hidden = false;
  var measured = compareRows.some(function (row) { return typeof row.latencyMs === "number" && isFinite(row.latencyMs); });
  // Issue #961: whether the persisted probe ring has any trend data yet.
  var trended = compareRows.some(function (row) { return row.trend && typeof row.trend.avg === "number"; });
  meta.hidden = false;
  meta.textContent = L(
    compareRows.length + " modelos comparados." + (measured
      ? " Latencia medida por la sonda opcional (#919); «n/d» = sin medidas."
      : " La sonda de latencia está desactivada: la columna de latencia muestra «n/d».")
    + (trended
      ? " Tendencia calculada sobre el histórico persistido de latencia."
      : ""),
    compareRows.length + " models compared." + (measured
      ? " Latency measured by the optional probe (#919); «n/d» = no measurements."
      : " The latency probe is disabled: the latency column shows «n/d».")
    + (trended
      ? " Trend computed from the persisted latency history."
      : ""));

  var columns = [
    ["label", L("Modelo", "Model"), "text"],
    ["vendor", L("Fabricante", "Vendor"), "text"],
    ["costInput", L("Coste entrada", "Input cost"), "num"],
    ["costOutput", L("Coste salida", "Output cost"), "num"],
    ["latencyMs", L("Latencia", "Latency"), "num"],
    // Issue #961: trend column — sample count plus mean/min/max of the
    // persisted probe ring, sorted by the mean.
    ["trend", L("Tendencia", "Trend"), "num"]
  ];
  var head = el("thead");
  var headRow = el("tr");
  columns.forEach(function (column, columnIndex) {
    var active = compareSort.key === column[0];
    var arrow = active ? (compareSort.dir < 0 ? " ▾" : " ▴") : "";
    var activate = function () {
      if (compareSort.key === column[0]) compareSort.dir *= -1;
      else compareSort = { key: column[0], dir: column[2] === "num" ? -1 : 1 };
      renderCompareTable();
      var ths = document.querySelectorAll("#compareTable th.sortable");
      if (ths[columnIndex]) { try { ths[columnIndex].focus(); } catch (_) { /* focus is best-effort */ } }
    };
    headRow.append(el("th", {
      className: (column[2] === "num" ? "num " : "") + "sortable",
      textContent: column[1] + arrow,
      attrs: {
        tabindex: "0",
        role: "button",
        "aria-sort": active ? (compareSort.dir < 0 ? "descending" : "ascending") : "none"
      },
      onclick: activate,
      onkeydown: function (event) {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); activate(); }
      }
    }));
  });
  head.append(headRow);
  table.append(head);

  var body = el("tbody");
  compareSorted().forEach(function (row) {
    var tr = el("tr");
    columns.forEach(function (column) {
      var value = compareValue(row, column[0]);
      var text = column[0] === "costInput" || column[0] === "costOutput" ? money(value)
        : column[0] === "latencyMs" ? (value === null ? L("n/d", "n/a") : num(value, 0) + " ms")
        : column[0] === "trend" ? (value === null ? L("n/d", "n/a")
          : row.trend.samples + (row.trend.samples === 1 ? L(" muestra", " sample") : L(" muestras", " samples"))
            + " · " + L("media", "mean") + " " + num(row.trend.avg, 0) + " ms ("
            + num(row.trend.min, 0) + "–" + num(row.trend.max, 0) + ")")
        : (value || "—");
      var cell = el("td", { className: column[2] === "num" ? "num small" : "small", textContent: text });
      if (column[0] === "vendor" && row.vendor && typeof vendorColor === "function") {
        cell.replaceChildren(
          el("span", { className: "dot", style: { background: vendorColor(row.vendor) } }),
          el("span", { textContent: " " + row.vendor })
        );
      }
      // Issue #979: sparkline of the persisted ring tail next to the trend
      // summary — decorative span (aria-hidden) so screen readers keep the
      // textual «N muestras · media X ms (min–max)» as the accessible name.
      if (column[0] === "trend" && value !== null && row.trend && Array.isArray(row.trend.recent)) {
        var spark = compareSparkline(row.trend.recent);
        if (spark) {
          cell.append(el("span", {
            className: "spark",
            textContent: " " + spark,
            attrs: {
              "aria-hidden": "true",
              title: L("Tendencia · últimas " + row.trend.recent.length + " muestras",
                       "Trend · last " + row.trend.recent.length + " samples")
            }
          }));
        }
      }
      tr.append(cell);
    });
    body.append(tr);
  });
  table.append(body);
}

/**
 * Issue #943: fetch GET /compare/models (token-guarded like /routers/metrics)
 * and render. Degradation is quiet: any failure leaves the table hidden with
 * a retry note, exactly like the health chunk does for its panels.
 */
async function loadModelCompare() {
  try {
    var response = await fetch("/compare/models", { headers: { "X-Router-Token": ROUTER_TOKEN } });
    var payload = response.ok ? await response.json() : null;
    compareRows = payload && Array.isArray(payload.models) ? payload.models : null;
  } catch (_) {
    compareRows = null;
  }
  renderCompareTable();
}

/**
 * Issue #943: refresh hook called from renderAll — re-fetches only once the
 * chunk already loaded data, so renderAll never fires /compare/models before
 * the user opens the Bench tab for the first time.
 */
async function refreshModelCompare() {
  if (compareRows === null) return;
  try {
    var response = await fetch("/compare/models", { headers: { "X-Router-Token": ROUTER_TOKEN } });
    var payload = response.ok ? await response.json() : null;
    if (payload && Array.isArray(payload.models)) compareRows = payload.models;
  } catch (_) { /* keep the last known rows */ }
  renderCompareTable();
}
`;

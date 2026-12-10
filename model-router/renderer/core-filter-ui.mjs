// Filter-UI fragment of client-core.mjs "core" section (issue #448): filter bar rendering, status and dirty marking.
// It is concatenated verbatim by client-core.mjs so the golden-pinned
// CLIENT_CORE bytes stay identical.
export const CORE_FILTER_UI = String.raw`

function filterActive() {
  return filters.provider !== "all" || filters.picked !== null;
}

/** Keys of the active models, or null when nothing is filtered. */
function activeKeySet() {
  if (!filterActive()) return null;
  var set = {};
  activeModels().forEach(function (model) { set[modelKey(model)] = true; });
  return set;
}

var mineKeys = null;

function isMine(key) {
  if (!mineKeys) {
    mineKeys = {};
    allModels().forEach(function (model) { mineKeys[modelKey(model)] = true; });
  }
  return mineKeys[key] === true;
}

function invalidateMineKeys() {
  mineKeys = null;
}

/**
 * Whether a model shows as selected in the filter bar. With no pick filter
 * active (filters.picked === null) every visible model is on, which is exactly
 * how togglePick seeds the set on the first click.
 */
function isPicked(key) {
  return !filters.picked || filters.picked[key] === true;
}

/**
 * Flips one model in or out of the selection. The first click on an unfiltered
 * panel seeds the set with everything currently visible, so a single click
 * removes one model instead of reducing the list to one.
 */
function togglePick(key) {
  var visible = activeModels().map(function (model) { return modelKey(model); });
  var next = {};
  if (filters.picked) {
    Object.keys(filters.picked).forEach(function (k) { if (filters.picked[k]) next[k] = true; });
  } else {
    visible.forEach(function (k) { next[k] = true; });
  }
  if (next[key]) delete next[key]; else next[key] = true;
  filters.picked = Object.keys(next).length ? next : null;
  renderFiltered();
}

function clearFilters() {
  filters = { provider: "all", picked: null };
  modelFilterExpanded = false;
  onlyMine = true;
  sceneVendors = null;
  sceneShowUnpriced = true;
  sceneShowEstimated = true;
  renderFiltered();
}

function toggleClass(node, name, on) {
  if (on) node.classList.add(name); else node.classList.remove(name);
}

function toggleButton(labelText, pressed, onClick, extra) {
  var button = el("button", {
    className: "toggle",
    type: "button",
    attrs: { "aria-pressed": pressed ? "true" : "false" },
    onclick: onClick
  });
  if (extra) button.append(extra);
  button.append(document.createTextNode(labelText));
  return button;
}

function providerCounts() {
  var counts = {};
  allModels().forEach(function (model) {
    var id = providerOf(model);
    counts[id] = (counts[id] || 0) + 1;
  });
  return counts;
}

function renderFilterBar() {
  var counts = providerCounts();
  var ids = Object.keys(counts).sort(function (a, b) {
    if (a === "copilot") return -1;
    if (b === "copilot") return 1;
    return providerLabel(a).localeCompare(providerLabel(b));
  });

  var providers = clear("providerFilter");
  providers.append(toggleButton(L("Todos ", "All ") + "(" + allModels().length + ")", filters.provider === "all",
    function () { filters.provider = "all"; filters.picked = null; modelFilterExpanded = false; renderFiltered(); }));
  ids.forEach(function (id) {
    providers.append(toggleButton(providerLabel(id) + " (" + counts[id] + ")", filters.provider === id, function () {
      filters.provider = id;
      // A selection made under another provider would leave an empty list.
      filters.picked = null;
      modelFilterExpanded = false;
      renderFiltered();
    }));
  });

  var host = clear("modelFilter");
  var visible = activeModels();
  if (!visible.length) {
    host.append(el("span", { className: "small muted", textContent: L("Ningún modelo seleccionado.", "No models selected.") }));
  } else {
    // Con el catálogo completo son cientos de chips: se muestra un trozo y el
    // resto tras «Mostrar todos», para que la barra no ocupe media pantalla.
    var LIMIT = 12;
    var list = (modelFilterExpanded || visible.length <= LIMIT) ? visible : visible.slice(0, LIMIT);
    list.forEach(function (model) {
      var key = modelKey(model);
      var swatch = el("span", { className: "swatch", style: { background: vendorColor(vendorOf(model)) } });
      host.append(toggleButton(model.label, isPicked(key), function () { togglePick(key); }, swatch));
    });
    if (visible.length > LIMIT) {
      var more = el("button", {
        className: "toggle mf-more", type: "button",
        textContent: modelFilterExpanded ? L("Ver menos", "Show less") : L("Mostrar los ", "Show the ") + visible.length + L(" modelos ▾", " models ▾"),
        onclick: function () { modelFilterExpanded = !modelFilterExpanded; renderFilterBar(); }
      });
      host.append(more);
    }
  }

  var actions = clear("filterActions");
  actions.append(el("button", {
    className: "toggle", type: "button", textContent: L("Todos", "All"),
    onclick: function () { filters.picked = null; renderFiltered(); }
  }));
  actions.append(el("button", {
    className: "toggle", type: "button", textContent: L("Ninguno", "None"),
    onclick: function () { filters.picked = {}; renderFiltered(); }
  }));
  actions.append(toggleButton(L("Solo mis modelos", "My models only"), onlyMine, function () {
    onlyMine = !onlyMine;
    renderFiltered();
  }));
  actions.append(el("button", {
    className: "toggle", type: "button", textContent: L("Quitar filtros", "Clear filters"),
    onclick: clearFilters
  }));

  renderFilterNote();
}

function renderFilterNote() {
  var total = allModels().length;
  var visible = activeModels().length;
  var parts = [];
  if (!filterActive()) {
    parts.push(L("Sin filtro: las recomendaciones, el gráfico y la tabla usan los ", "No filter: recommendations, chart, and table use your ") + total + L(" modelos que tienes.", " models."));
    parts.push(L("Elige un fabricante o desmarca modelos para ver qué conviene dentro de ese subconjunto.", "Pick a manufacturer or uncheck models to see what works best within that subset."));
  } else {
    parts.push(L("Filtro activo: ", "Filter active: ") + visible + L(" de ", " of ") + total + L(" modelos.", " models."));
    if (filters.provider !== "all") parts.push(L("Fabricante: ", "Manufacturer: ") + providerLabel(filters.provider) + ".");
    if (filters.picked) parts.push(L("Selección manual de modelos.", "Manual model selection."));
    parts.push(L("Las recomendaciones de la pestaña Enrutado se están calculando solo con estos modelos.", "Recommendations in the Routing tab are now computed only from these models."));
  }
  parts.push(L("Las notas salen del ranking público; si tu modelo no está medido directamente, se estima a partir de variantes de su familia y se marca con ~. Un modelo sin ninguna referencia se evalúa solo por precio y velocidad, y la tarjeta lo avisa.", "Notes come from the public ranking; if your model is not measured directly, it is estimated from variants of its family and marked with ~. A model with no reference is judged only by price and speed, and the card says so."));
  parts.push(onlyMine
    ? L("La tabla y el mapa 3D muestran solo los modelos que puedes elegir; quita el boton Solo mis modelos para ver todo el campo publico.", "The table and 3D map show only the models you can pick; turn off My models only to see the full public field.")
    : L("La tabla y el mapa 3D muestran todo el campo publico; las filas y esferas resaltadas son los modelos que tienes.", "The table and 3D map show the whole public field; highlighted rows and spheres are your models."));
  document.getElementById("filterNote").textContent = parts.join(" ");
}

function renderFilterBanner() {
  var host = document.getElementById("filterBanner");
  if (!host) return;
  clear("filterBanner");
  if (!filterActive()) { host.classList.add("hidden"); return; }
  host.classList.remove("hidden");
  var providerInfo = "";
    if (filters.provider !== "all") {
      var pid = filters.provider;
      var plabel = providerLabel(pid);
      // Show full provider ID when the label is a generated fallback (prefijo "BYOK ·" o legacy "Proveedor externo").
      var showId = isAutoProviderLabel(plabel);
      providerInfo = " (" + plabel + (showId ? " — ID: " + pid + ")" : ")");
    }
    host.append(el("span", {
      textContent: L("Estas recomendaciones usan ", "These recommendations use ") + activeModels().length +
        L(" de ", " of ") + allModels().length + L(" modelos", " models") + providerInfo + "."
    }));
  host.append(el("button", {
    className: "toggle", type: "button", textContent: L("Quitar filtros", "Clear filters"), onclick: clearFilters
  }));
}

/** Re-renders everything that depends on the active filter. */
function renderFiltered() {
  invalidateMineKeys();
  renderFilterBar();
  renderFilterBanner();
  renderRecommendations();
  // Issue #963 (round 2): the scatter/table/legend renderers live in the
  // on-demand bench-panel and scene chunks — typeof-guarded because the
  // chunk may not have loaded yet (hidden panels render nothing until then;
  // the chunk primers re-render right after the chunk lands).
  if (typeof renderScatter === "function") renderScatter();
  if (typeof renderBenchTable === "function") renderBenchTable();
  primeSceneChunk();
  // Issue #963: scene state lives in the on-demand scene chunk; only reset
  // it once the chunk has landed.
  if (panelChunks.scene.status === "loaded") {
    sceneSignature = null;
    var panel = document.querySelector('[data-panel="scene"]');
    if (three || (panel && panel.dataset.active === "true")) ensureScene();
  }
}

function setStatus(text, tone) {
  var node = document.getElementById("status");
  node.textContent = text || "";
  if (tone) node.dataset.tone = tone; else delete node.dataset.tone;
  // Issue #749: mirror the status text into the polite aria-live region
  // (announceStatus lives in client-modal.mjs) so save/undo results are
  // announced. Guarded because unit sandboxes evaluate this fragment without
  // the modal fragment.
  try { announceStatus(text || ""); } catch (_) {}
}

function markDirty() {
  dirty = true;
  setStatus(L("Hay cambios sin guardar.", "Unsaved changes."), "warn");
}

`;

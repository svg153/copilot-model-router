// Formatting fragment of client-core.mjs "core" section (issue #448): language, numbers, vendors, tiers, lookups.
// It is concatenated verbatim by client-core.mjs so the golden-pinned
// CLIENT_CORE bytes stay identical.
export const CORE_FORMAT = String.raw`// --- formatting -------------------------------------------------------------

var CAPABILITIES = {
  total: "Nota global",
  reasoning: "Razonamiento",
  coding: "Código",
  agent: "Agente y herramientas",
  tau: "Diálogo con herramientas (τ-bench)",
  terminal: "Terminal",
  liveCodeBench: "Código en vivo",
  education: "Educación",
  medical: "Medicina",
  finance: "Finanzas",
  law: "Legal",
  language: "Idioma"
};

// ── Idioma de la interfaz (bilingüe ES/EN) ───────────────────────────────
// UI_LANG lo fija el script del <head> (localStorage "mr-lang" o idioma del
// navegador) y se lee aquí al arrancar el cliente. L(es, en) se evalúa en
// tiempo de render: los textos dinámicos se cambian con volver a llamar a
// renderAll(); los estáticos del body viven duplicados en spans .ie/.ien.
var langRefreshers = [];
function L(es, en) { return UI_LANG === "en" ? en : es; }
function setLang(next) {
    UI_LANG = next;
    var root = document.documentElement;
    root.setAttribute("data-lang", next);
    root.setAttribute("lang", next);
    try { localStorage.setItem("mr-lang", next); } catch (e) {}
    VENDOR_FALLBACK = L("Sin identificar", "Unidentified");
    langRefreshers.forEach(function (fn) { fn(); });
}
(function wireLangToggle() {
    var btn = document.getElementById("langToggle");
    if (!btn) return;
    btn.onclick = function () {
        setLang(UI_LANG === "es" ? "en" : "es");
        if (typeof renderAll === "function") renderAll();
    };
})();
// Las cadenas que viven en constantes de módulo (etiquetas de categoría,
// textos de política...) se recomponen en sus propios ficheros registrándose
// aquí con langRefreshers.push(...).

var VENDOR_FALLBACK = L("Sin identificar", "Unidentified");

function num(value, digits, suffix) {
  if (typeof value !== "number" || !isFinite(value)) return "—";
  var text = value.toFixed(digits === undefined ? 1 : digits);
  return suffix ? text + suffix : text;
}

function money(value) {
  if (typeof value !== "number" || !isFinite(value)) return "—";
  if (value === 0) return L("gratis", "free");
  if (value < 0.01) return "$" + value.toFixed(4);
  if (value < 10) return "$" + value.toFixed(2);
  return "$" + value.toFixed(1);
}

function contextLabel(tokens) {
  if (typeof tokens !== "number" || !tokens) return "—";
  if (tokens >= 1000000) return (tokens / 1000000).toFixed(tokens % 1000000 ? 1 : 0) + "M";
  return Math.round(tokens / 1000) + "K";
}

function vendorOf(model) {
  return model.vendor || VENDOR_FALLBACK;
}

/**
 * A curated hue per known vendor, so two vendors never land on the same colour
 * by accident. Anything unknown falls back to a golden-angle spread of its own
 * hash, which keeps neighbours far apart instead of clustering in the greens.
 */
var VENDOR_HUES = {
  Anthropic: 24, OpenAI: 158, Google: 210, Alibaba: 275, DeepSeek: 195,
  "Z.ai": 340, Xiaomi: 42, "Moonshot AI": 302, ByteDance: 175, Tencent: 228,
  xAI: 0, Baidu: 252, MiniMax: 315, Meta: 205, Microsoft: 190, Mistral: 30,
  Cohere: 285, Perplexity: 165, StepFun: 120, NVIDIA: 95, Amazon: 62,
  "GitHub Copilot": 265, AI21: 350
};

function vendorHue(vendor) {
  var key = String(vendor || "?");
  if (Object.prototype.hasOwnProperty.call(VENDOR_HUES, key)) return VENDOR_HUES[key];
  var h = 0;
  for (var i = 0; i < key.length; i++) h = (h * 131 + key.charCodeAt(i)) >>> 0;
  return Math.round((h * 137.508) % 360);
}

function vendorColor(vendor) {
  return "hsl(" + vendorHue(vendor) + " 68% 48%)";
}

/**
 * three.js setStyle() only understands comma-separated hsl(), so the CSS form
 * above silently resolves to white. Hand it an integer instead.
 */
function hslToHex(h, s, l) {
  var sat = s / 100, lum = l / 100;
  var c = (1 - Math.abs(2 * lum - 1)) * sat;
  var hp = (((h % 360) + 360) % 360) / 60;
  var x = c * (1 - Math.abs((hp % 2) - 1));
  var r = 0, g = 0, b = 0;
  if (hp < 1) { r = c; g = x; }
  else if (hp < 2) { r = x; g = c; }
  else if (hp < 3) { g = c; b = x; }
  else if (hp < 4) { g = x; b = c; }
  else if (hp < 5) { r = x; b = c; }
  else { r = c; b = x; }
  var m = lum - c / 2;
  return ((Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255)) >>> 0;
}

function vendorHex(vendor) {
  return hslToHex(vendorHue(vendor), 68, 48);
}

var TIER_LABEL = { low: "bajo", medium: "medio", high: "alto", very_high: "muy alto", byok: "externo", unknown: "?" };
// Las etiquetas de categoría de precio son texto de interfaz: se recomponen
// con el idioma (igual que CAPABILITIES hace en client-bench.mjs).
(function tierLabelLang() {
  function refreshTiers() {
    TIER_LABEL.low = L("bajo", "low");
    TIER_LABEL.medium = L("medio", "medium");
    TIER_LABEL.high = L("alto", "high");
    TIER_LABEL.very_high = L("muy alto", "very high");
    TIER_LABEL.byok = L("externo", "external");
  }
  refreshTiers();
  langRefreshers.push(refreshTiers);
})();

function tierChip(tier) {
  return el("span", { className: "chip", dataset: { tier: tier || "unknown" }, textContent: TIER_LABEL[tier] || tier || "?" });
}

function hasModel(id) {
  return catalog.some(function (group) {
    return group.models.some(function (model) { return model.id === id; });
  });
}

function findModel(id) {
  for (var i = 0; i < catalog.length; i++) {
    var group = catalog[i];
    for (var j = 0; j < group.models.length; j++) {
      if (group.models[j].id === id) return group.models[j];
    }
  }
  // La tabla de benchmarks y el 3D llevan la clave normalizada, no el id crudo.
  for (var k = 0; k < catalog.length; k++) {
    var models = catalog[k].models;
    for (var m = 0; m < models.length; m++) {
      if (modelKey(models[m]) === id) return models[m];
    }
  }
  return null;
}

/**
 * Effort levels the given model actually supports. The snapshot carries a
 * per-model effortOptions list; when it is missing or unknown we must not
 * pretend to know, so every level stays selectable.
 */
function effortOptionsFor(id) {
  var model = findModel(id);
  if (model && Array.isArray(model.effortOptions) && model.effortOptions.length) return model.effortOptions;
  return effortLevels;
}

function findBenchRow(id) {
  var rows = scoredRows();
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].id === id) return rows[i];
  }
  return null;
}

// Issue #769: memoize the flatten. Every render used to rebuild the full
// list (reduce + concat over ~1700 models) several times per pass. The
// catalog array is replaced wholesale on refresh (never mutated in place),
// so reference equality against the catalog array is a safe invalidation key.
var _allModelsCache = null;
var _allModelsCatalog = null;
function allModels() {
  if (_allModelsCache !== null && _allModelsCatalog === catalog) return _allModelsCache;
  _allModelsCatalog = catalog;
  _allModelsCache = catalog.reduce(function (acc, group) { return acc.concat(group.models); }, []);
  return _allModelsCache;
}

`;

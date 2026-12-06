// Filtering fragment of client-core.mjs "core" section (issue #448): keys, providers, active-model selection.
// It is concatenated verbatim by client-core.mjs so the golden-pinned
// CLIENT_CORE bytes stay identical.
export const CORE_FILTERING = String.raw`// --- filtering --------------------------------------------------------------

/**
 * Mirrors normalizeKey() in enrichment.mjs. The snapshot keys models by a
 * lowercased alphanumeric-only form, so "claude-opus-5.5" and the leaderboard's
 * "claudeopus55" have to be reduced the same way before they can be matched.
 */
function normalizeKey(value) {
  return String(value === null || value === undefined ? "" : value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function modelKey(model) {
  return model.key || normalizeKey(model.id);
}

/** A BYOK id is "<provider>/<model>"; a Copilot id has no slash. */
function providerOf(model) {
  var slash = model.id.indexOf("/");
  return slash > 0 ? model.id.slice(0, slash) : "copilot";
}

function providerLabel(id) {
  for (var i = 0; i < catalog.length; i++) {
    if (catalog[i].id === id) return localizeAutoProviderLabel(catalog[i].label);
  }
  return id;
}

// El servidor autogenera etiquetas de proveedor caído con el prefijo "BYOK ·";
// isAutoProviderLabel detecta también el prefijo legacy ("Proveedor externo …")
// para que datos guardados en versiones anteriores sigan mostrándose igual.
var AUTO_PROVIDER_PREFIX = "BYOK ·";
var LEGACY_AUTO_PROVIDER_PREFIXES = [
  { es: "Proveedor externo", en: "External provider" },
];
function localizeAutoProviderLabel(label) {
  if (typeof label !== "string") return label;
  if (label.indexOf(AUTO_PROVIDER_PREFIX) === 0) return label; // language-neutral
  for (var j = 0; j < LEGACY_AUTO_PROVIDER_PREFIXES.length; j++) {
    var entry = LEGACY_AUTO_PROVIDER_PREFIXES[j];
    if (label.indexOf(entry.es) === 0) {
      return L(entry.es, entry.en) + label.slice(entry.es.length);
    }
  }
  return label;
}
function isAutoProviderLabel(label) {
  if (typeof label !== "string") return false;
  if (label.indexOf(AUTO_PROVIDER_PREFIX) === 0) return true;
  for (var j = 0; j < LEGACY_AUTO_PROVIDER_PREFIXES.length; j++) {
    if (label.indexOf(LEGACY_AUTO_PROVIDER_PREFIXES[j].es) === 0) return true;
  }
  return false;
}

/** The models every ranking, chart and scene works from. */
function activeModels() {
  var list = allModels();
  if (filters.provider !== "all") {
    list = list.filter(function (model) { return providerOf(model) === filters.provider; });
  }
  if (filters.picked) {
    list = list.filter(function (model) { return filters.picked[modelKey(model)] === true; });
  }
  return list;
}

`;

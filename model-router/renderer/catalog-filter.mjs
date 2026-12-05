// Single source of the catalog table's free-text filter (issue #106).
//
// The renderer embeds CATALOG_FILTER_SRC verbatim in the client script, and
// test/catalog-filter.test.mjs imports the real catalogFilter defined here,
// so the tested code is the exact source text the browser runs: a semantic
// regression fails the unit tests, and dropping the embedding surfaces in
// the renderer goldens.
//
// Keep catalogFilter written at column 0: CATALOG_FILTER_SRC is built with
// Function.prototype.toString(), which must reproduce the embedded bytes.
const FILTER_DOC = `/**
 * Pure function: returns a new array of group objects whose models match
 * the free-text search query (case-insensitive).  Models whose id, label or
 * vendor contain the query text are kept.  When the query is empty the
 * original groups are returned unchanged.  This function has no side
 * effects and is safe to call during render.
 */
`;

function catalogFilter(models, query) {
  if (!query) return models;
  var q = query.toLowerCase();
  return models.filter(function (model) {
    return (model.id && model.id.toLowerCase().indexOf(q) !== -1) ||
           (model.label && model.label.toLowerCase().indexOf(q) !== -1) ||
           (model.vendor && model.vendor.toLowerCase().indexOf(q) !== -1);
  });
}

export const CATALOG_FILTER_SRC = FILTER_DOC + catalogFilter.toString();

export { catalogFilter };

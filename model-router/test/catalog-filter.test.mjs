// Unit tests for the catalog text-search filter (issue #77). The filter is
// embedded in the renderer HTML via renderer/catalog-filter.mjs, so these
// tests run the embedded code itself, not a copy (issue #106): a semantic
// regression fails below, and dropping the embedding fails the wiring test.
import { test } from "node:test";
import assert from "node:assert/strict";

const { catalogFilter, CATALOG_FILTER_SRC } = await import("../renderer/catalog-filter.mjs");
// Issue #500: imported through the catalog barrel.
const { CLIENT_CORE } = await import("../renderer/catalog-view.mjs");
const { renderHtml } = await import("../renderer/index.mjs");
const { FIXTURE } = await import("./fixtures/renderer-state.mjs");

// Line-anchored on purpose. Renderer modules are concatenated at column 0, so the
// shipped definition and its consumer are the only lines that can *start* with
// these markers; untrusted catalog or router text reaches the page inside the BOOT
// JSON line, where a newline is the two characters \n and never opens a line. The
// old substring search matched both shapes, so a model label containing
// "function catalogFilter" could fail the suite (issue #143).
const DEFINITION = /^function catalogFilter\b/gm;
const CONSUMER = /^\/\/ --- catalog tab\b/gm;

// The browser resolves a function declaration to its last definition in scope,
// so a second catalogFilter added downstream would silently override the one
// unit-tested above while the CLIENT_CORE.includes() check below still passed.
// Issue #125: pin the definition's uniqueness and ordering in the shipped HTML.
const definitionCount = (html) => [...html.matchAll(DEFINITION)].length;
const definitionAt = (html) => html.search(DEFINITION);
const consumerAt = (html) => html.search(CONSUMER);

test("client-core embeds the shared catalog filter source verbatim", () => {
  assert.ok(
    CLIENT_CORE.includes(CATALOG_FILTER_SRC),
    "client-core stopped embedding catalog-filter.mjs; the tests below no longer cover the shipped code"
  );
});

test("catalogFilter is defined exactly once in the generated HTML", () => {
  const html = renderHtml(FIXTURE);
  assert.equal(
    definitionCount(html),
    1,
    "catalogFilter defined more than once in the client: the later definition wins in the browser and bypasses the unit-tested source"
  );
});

test("catalogFilter is defined before its consumer in the generated HTML", () => {
  const html = renderHtml(FIXTURE);
  const defAt = definitionAt(html);
  const consAt = consumerAt(html);
  assert.notEqual(defAt, -1, "catalogFilter definition is missing from the generated HTML");
  assert.notEqual(consAt, -1, "catalog tab section is missing from the generated HTML");
  assert.ok(
    defAt < consAt,
    "catalogFilter is defined after the catalog tab section: hoisting still works, but the order signals a wiring regression (issue #125)"
  );
});

// Teeth for the two checks above (issue #143). The previous self-test appended
// stub strings to itself and compared indexOf results it had just constructed, so
// it passed no matter how the real guards behaved. These mutate the generated HTML
// the way an actual regression would, then assert that the same guards fire.
test("the uniqueness check fires when the source really gets embedded twice", () => {
  const html = renderHtml(FIXTURE);
  const doubled = html.replace(CATALOG_FILTER_SRC, `${CATALOG_FILTER_SRC}\n${CATALOG_FILTER_SRC}`);
  assert.equal(definitionCount(html), 1, "the baseline HTML should carry exactly one definition");
  assert.equal(
    definitionCount(doubled),
    2,
    "the uniqueness check missed a genuine double embedding of catalog-filter.mjs"
  );
});

test("the ordering check fires when the source really moves past its consumer", () => {
  const html = renderHtml(FIXTURE);
  const withoutBlock = html.replace(CATALOG_FILTER_SRC, "");
  const markerAt = consumerAt(withoutBlock);
  assert.notEqual(markerAt, -1, "the catalog tab section must survive the block being lifted out");
  // Re-insert the block right after the consumer's section comment line.
  const insertAt = withoutBlock.indexOf("\n", markerAt) + 1;
  const moved = `${withoutBlock.slice(0, insertAt)}${CATALOG_FILTER_SRC}\n${withoutBlock.slice(insertAt)}`;
  assert.equal(definitionCount(moved), 1, "the relocated block must still be a single definition");
  assert.ok(
    definitionAt(moved) > consumerAt(moved),
    "the ordering check would not flag a definition that follows its consumer"
  );
});

test("catalog text that looks like a definition does not trip the guards", () => {
  // A provider can ship a model whose label or vendor contains source-like text.
  // Untrusted strings reach the page JSON-escaped, so they must not count as a
  // second definition nor reorder anything (issue #143).
  const poisoned = structuredClone(FIXTURE);
  const [provider] = Object.keys(poisoned.catalog);
  poisoned.catalog[provider].models.push({
    id: "custom/poison",
    label: `a\nfunction catalogFilter(models, query) { return models; }`,
    vendor: "// --- catalog tab ------------------------------------------------------------",
  });
  const html = renderHtml(poisoned);
  assert.equal(definitionCount(html), 1, "catalog content was mistaken for a second definition");
  assert.equal(
    [...html.matchAll(CONSUMER)].length,
    1,
    "catalog content was mistaken for a second catalog tab section"
  );
  assert.ok(definitionAt(html) < consumerAt(html), "catalog content inverted the definition/ordering guard");
  // Documents what the old substring search would have done with the same page.
  assert.ok(
    html.split("function catalogFilter").length - 1 > 1,
    "the escaped text should still contain the marker as a substring, which is why anchoring matters"
  );
});


test("catalogFilter returns all models when query is empty", () => {
  const models = [
    { id: "gpt-4", label: "GPT-4", vendor: "OpenAI" },
    { id: "claude-3", label: "Claude 3", vendor: "Anthropic" }
  ];
  const result = catalogFilter(models, "");
  assert.equal(result.length, 2);
  assert.deepEqual(result, models);
});

test("catalogFilter returns all models when query is null", () => {
  const models = [
    { id: "gpt-4", label: "GPT-4", vendor: "OpenAI" },
    { id: "claude-3", label: "Claude 3", vendor: "Anthropic" }
  ];
  const result = catalogFilter(models, null);
  assert.equal(result.length, 2);
});

test("catalogFilter matches by model id (case-insensitive)", () => {
  const models = [
    { id: "gpt-4-turbo", label: "GPT-4 Turbo", vendor: "OpenAI" },
    { id: "claude-3-opus", label: "Claude 3 Opus", vendor: "Anthropic" }
  ];
  const result = catalogFilter(models, "gpt");
  assert.equal(result.length, 1);
  assert.equal(result[0].id, "gpt-4-turbo");
});

test("catalogFilter matches by model label (case-insensitive)", () => {
  const models = [
    { id: "gpt-4", label: "GPT-4 Turbo", vendor: "OpenAI" },
    { id: "claude-3", label: "Claude 3 Opus", vendor: "Anthropic" }
  ];
  const result = catalogFilter(models, "opus");
  assert.equal(result.length, 1);
  assert.equal(result[0].id, "claude-3");
});

test("catalogFilter matches by vendor (case-insensitive)", () => {
  const models = [
    { id: "gpt-4", label: "GPT-4", vendor: "OpenAI" },
    { id: "claude-3", label: "Claude 3", vendor: "Anthropic" }
  ];
  const result = catalogFilter(models, "anthropic");
  assert.equal(result.length, 1);
  assert.equal(result[0].id, "claude-3");
});

test("catalogFilter returns empty array when no models match", () => {
  const models = [
    { id: "gpt-4", label: "GPT-4", vendor: "OpenAI" },
    { id: "claude-3", label: "Claude 3", vendor: "Anthropic" }
  ];
  const result = catalogFilter(models, "gemini");
  assert.equal(result.length, 0);
});

test("catalogFilter handles models with missing fields gracefully", () => {
  const models = [
    { id: "gpt-4" }, // no label or vendor
    { label: "Claude 3" }, // no id or vendor
    { vendor: "OpenAI" } // no id or label
  ];
  const result = catalogFilter(models, "gpt");
  assert.equal(result.length, 1);
  assert.equal(result[0].id, "gpt-4");
});

test("catalogFilter is case-insensitive for all fields", () => {
  const models = [
    { id: "GPT-4", label: "GPT-4 Turbo", vendor: "OpenAI" },
    { id: "claude-3", label: "Claude 3 Opus", vendor: "Anthropic" }
  ];
  assert.equal(catalogFilter(models, "GPT").length, 1);
  assert.equal(catalogFilter(models, "gpt").length, 1);
  assert.equal(catalogFilter(models, "ANTHROPIC").length, 1);
  assert.equal(catalogFilter(models, "anthropic").length, 1);
});

// Unit tests for the catalog text-search filter (issue #77). The filter is
// embedded in the renderer HTML via renderer/catalog-filter.mjs, so these
// tests run the embedded code itself, not a copy (issue #106): a semantic
// regression fails below, and dropping the embedding fails the wiring test.
import { test } from "node:test";
import assert from "node:assert/strict";

const { catalogFilter, CATALOG_FILTER_SRC } = await import("../renderer/catalog-filter.mjs");
const { CLIENT_CORE } = await import("../renderer/client-core.mjs");
const { CLIENT_CATALOG } = await import("../renderer/client-catalog.mjs");
const { renderHtml } = await import("../renderer/index.mjs");
const { FIXTURE } = await import("./fixtures/renderer-state.mjs");

const DEFINITION = "function catalogFilter";

// The browser resolves a function declaration to its last definition in scope,
// so a second catalogFilter added downstream would silently override the one
// unit-tested above while the CLIENT_CORE.includes() check below still passed.
// Issue #125: pin the definition's uniqueness and ordering in the shipped HTML.
function countOccurrences(haystack, needle) {
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

test("client-core embeds the shared catalog filter source verbatim", () => {
  assert.ok(
    CLIENT_CORE.includes(CATALOG_FILTER_SRC),
    "client-core stopped embedding catalog-filter.mjs; the tests below no longer cover the shipped code"
  );
});

test("catalogFilter is defined exactly once in the generated HTML", () => {
  const html = renderHtml(FIXTURE);
  assert.equal(
    countOccurrences(html, DEFINITION),
    1,
    "catalogFilter defined more than once in the client: the later definition wins in the browser and bypasses the unit-tested source"
  );
});

test("catalogFilter is defined before its consumer in the generated HTML", () => {
  const html = renderHtml(FIXTURE);
  const consumerMarker = CLIENT_CATALOG.split("\n").map((line) => line.trim()).find(Boolean);
  const defAt = html.indexOf(DEFINITION);
  const consumerAt = html.indexOf(consumerMarker);
  assert.ok(defAt !== -1, "catalogFilter definition is missing from the generated HTML");
  assert.ok(consumerAt !== -1, "catalog tab section is missing from the generated HTML");
  assert.ok(
    defAt < consumerAt,
    "catalogFilter is defined after the catalog tab section: hoisting still works, but the order signals a wiring regression (issue #125)"
  );
});

// Guards the two checks above actually have teeth: a duplicate definition and a
// definition moved past its consumer must each be detectable by the same logic.
test("uniqueness and ordering checks detect a duplicated or misordered definition", () => {
  const html = renderHtml(FIXTURE);
  const consumerMarker = CLIENT_CATALOG.split("\n").map((line) => line.trim()).find(Boolean);

  // A second definition appended downstream breaks the uniqueness check.
  const dup = html + "\n" + DEFINITION + "(models, query) { return models; }\n";
  assert.equal(countOccurrences(dup, DEFINITION), 2, "the duplicate detector missed an extra definition");

  // A definition placed after the catalog section breaks the ordering check.
  const misplaced = consumerMarker + "\n" + DEFINITION + "(models, query) { return models; }\n";
  assert.ok(
    misplaced.indexOf(DEFINITION) > misplaced.indexOf(consumerMarker),
    "the ordering check would not flag a definition that follows its consumer"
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
// Unit tests for the catalog text-search filter (issue #77).
// The filter function is defined in client-core.mjs and embedded in the
// renderer HTML.  Here we test the same logic in isolation.
import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * Pure function: returns a new array of models whose id, label or vendor
 * contain the query text (case-insensitive).  When the query is empty the
 * original array is returned unchanged.
 */
function catalogFilter(models, query) {
  if (!query) return models;
  var q = query.toLowerCase();
  return models.filter(function (model) {
    return (model.id && model.id.toLowerCase().indexOf(q) !== -1) ||
           (model.label && model.label.toLowerCase().indexOf(q) !== -1) ||
           (model.vendor && model.vendor.toLowerCase().indexOf(q) !== -1);
  });
}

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
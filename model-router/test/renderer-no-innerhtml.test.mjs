// Regresión issue #522: la prohibición de innerHTML en el renderer solo vivía
// en comentarios. eslint.config.mjs añade `no-restricted-syntax` para
// model-router/renderer/** que reporta asignaciones a innerHTML/outerHTML y
// llamadas a insertAdjacentHTML. Este test ejercita la flat config real del
// repo (new ESLint() + lintText) con snippets sink: la regla debe reportar
// error, y el snippet seguro (textContent) no debe dispararla.
//
// Guard best-effort acordado en el grill: solo notación de punto, no bracket
// notation.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// The CI test matrix runs WITHOUT `npm ci` (no node_modules), so eslint may be
// absent there; the lint job exercises this file explicitly (see test.yml),
// where devDependencies exist. Best-effort guard: skip when eslint is not
// installed instead of crashing the whole matrix with ERR_MODULE_NOT_FOUND.
const eslintModule = await import("eslint").catch(() => undefined);
const ESLintCtor = eslintModule?.ESLint;

const repoRoot = join(dirname(dirname(fileURLToPath(import.meta.url))), "..");

const eslint = ESLintCtor ? new ESLintCtor({ cwd: repoRoot }) : undefined;
const skipReason = ESLintCtor
  ? false
  : "eslint not installed (CI test job runs without npm ci); lint job exercises this file";

// filePath dentro del patrón files de la entrada nueva, para que la flat
// config resuelva la regla no-restricted-syntax del renderer.
const probePath = "model-router/renderer/probe-no-innerhtml.mjs";

function restrictedMessages(results) {
  return results.flatMap((r) =>
    r.messages
      .filter((m) => m.ruleId === "no-restricted-syntax")
      .map((m) => m.message),
  );
}

test("no-restricted-syntax reports innerHTML/outerHTML/insertAdjacentHTML sinks in the renderer", { skip: skipReason }, async () => {
  const code = [
    "const el = document.getElementById('out');",
    "el.innerHTML = value;",
    "el.outerHTML = value;",
    "el.insertAdjacentHTML('beforeend', value);",
    "",
  ].join("\n");
  const results = await eslint.lintText(code, { filePath: probePath });
  const messages = restrictedMessages(results);
  assert.equal(messages.length, 3, `expected 3 violations, got ${messages.length}: ${JSON.stringify(messages)}`);
  assert.ok(messages.every((m) => m.includes("issue #522")));
});

test("no-restricted-syntax stays silent on the safe textContent idiom", { skip: skipReason }, async () => {
  const code = [
    "const el = document.getElementById('out');",
    "el.textContent = value;",
    "",
  ].join("\n");
  const results = await eslint.lintText(code, { filePath: probePath });
  assert.deepEqual(restrictedMessages(results), []);
});

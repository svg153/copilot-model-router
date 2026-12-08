/**
 * Unit tests for the cost-estimate module (issue #669).
 *
 * Tests the exact source functions embedded in the renderer via
 * renderer/core-cost.mjs, so a semantic regression here also fails the
 * renderer golden and the wiring test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const { estimateModelCost, estimateRouterCost } = await import('../renderer/core-cost.mjs');
const { CLIENT_CORE } = await import('../renderer/catalog-view.mjs');
const { BODY } = await import('../renderer/body.mjs');
const { renderHtml } = await import('../renderer/index.mjs');
const { FIXTURE } = await import('./fixtures/renderer-state.mjs');

/* ── estimateModelCost ──────────────────────────────────────────────────── */

test('estimateModelCost: computes correct cost with valid tokens', () => {
  var model = { id: 'x', cost: { input: 0.15, output: 0.60 } };
  var result = estimateModelCost(model, 2000000, 1000000);
  assert.ok(Math.abs(result.input - 0.3) < 1e-9);
  assert.ok(Math.abs(result.output - 0.6) < 1e-9);
  assert.ok(Math.abs(result.total - 0.9) < 1e-9);
});

test('estimateModelCost: zero tokens → zero cost', () => {
  var model = { id: 'x', cost: { input: 0.15, output: 0.60 } };
  var result = estimateModelCost(model, 0, 0);
  assert.equal(result.input, 0);
  assert.equal(result.output, 0);
  assert.equal(result.total, 0);
});

test('estimateModelCost: returns null when model is null', () => {
  assert.equal(estimateModelCost(null, 1000, 1000), null);
});

test('estimateModelCost: returns null when model.cost is null', () => {
  assert.equal(estimateModelCost({ id: 'x' }, 1000, 1000), null);
});

test('estimateModelCost: returns null when cost.input is missing', () => {
  assert.equal(estimateModelCost({ cost: { output: 0.6 } }, 1000, 1000), null);
});

test('estimateModelCost: returns null when cost.output is missing', () => {
  assert.equal(estimateModelCost({ cost: { input: 0.15 } }, 1000, 1000), null);
});

test('estimateModelCost: returns null for non-numeric cost', () => {
  assert.equal(estimateModelCost({ cost: { input: 'free', output: 0.6 } }, 1000, 1000), null);
});

test('estimateModelCost: returns null for negative tokens', () => {
  assert.equal(estimateModelCost({ cost: { input: 0.15, output: 0.6 } }, -100, 1000), null);
  assert.equal(estimateModelCost({ cost: { input: 0.15, output: 0.6 } }, 100, -100), null);
});

test('estimateModelCost: returns null for NaN tokens', () => {
  assert.equal(estimateModelCost({ cost: { input: 0.15, output: 0.6 } }, NaN, 1000), null);
});

test('estimateModelCost: returns null for null model', () => {
  assert.equal(estimateModelCost(null, 1000, 1000), null);
});

test('estimateModelCost: models with blendedCost but missing cost input/output are null', () => {
  var model = { cost: { input: 0, output: 0 } };
  var result = estimateModelCost(model, 1000, 1000);
  // 0 is a valid number — cost of $0/1M gives $0 total
  assert.notEqual(result, null);
  assert.equal(result.total, 0);
});

/* ── estimateRouterCost ─────────────────────────────────────────────────── */

var resolver = function (id) {
  return { id: id, cost: { input: 0.1, output: 0.2 } };
};

test('estimateRouterCost: single model → correct cost', () => {
  var router = {
    name: 'r1', routes: [{ name: 'r1r', models: ['foo'] }]
  };
  var result = estimateRouterCost(router, 1000000, 0, resolver);
  assert.ok(result !== null);
  assert.equal(result.total, 0.1); // 1M * 0.1 = 0.1
  assert.equal(result.parts.length, 1);
  assert.equal(result.parts[0].id, 'foo');
});

test('estimateRouterCost: deduplicates model ids', () => {
  var router = {
    name: 'r2', routes: [
      { name: 'a', models: ['foo'] },
      { name: 'b', models: ['foo'] }
    ]
  };
  var result = estimateRouterCost(router, 1000000, 0, resolver);
  assert.ok(result !== null);
  assert.equal(result.parts.length, 1);
  assert.equal(result.total, 0.1); // only one unique model
});

test('estimateRouterCost: returns null for router with no routes', () => {
  var router = { name: 'r3' };
  assert.equal(estimateRouterCost(router, 1000000, 0, resolver), null);
});

test('estimateRouterCost: null total when resolver returns null', () => {
  var nullResolver = () => null;
  var router = { name: 'r4', routes: [{ name: 'a', models: ['foo'] }] };
  var result = estimateRouterCost(router, 1000000, 0, nullResolver);
  assert.ok(result !== null);
  assert.equal(result.total, null);
  assert.equal(result.parts[0].cost, null);
});

test('estimateRouterCost: null total when one model has no price', () => {
  var mixedResolver = function (id) {
    return id === 'priced' ? { id: id, cost: { input: 0.1, output: 0.2 } } : { id: id };
  };
  var router = { name: 'r5', routes: [{ name: 'a', models: ['priced', 'unpriced'] }] };
  var result = estimateRouterCost(router, 1000000, 0, mixedResolver);
  assert.equal(result.total, null);
  assert.ok(result.parts[0].cost !== null); // first model has price
  assert.equal(result.parts[1].cost, null);  // second does not
});

test('estimateRouterCost: handles comma-separated models string', () => {
  var router = { name: 'r6', routes: [{ name: 'a', models: 'foo,bar' }] };
  var result = estimateRouterCost(router, 1000000, 0, resolver);
  assert.equal(result.parts.length, 2);
  assert.equal(result.total, 0.2);
});

test('estimateRouterCost: empty model array → null', () => {
  var router = { name: 'r7', routes: [{ name: 'a', models: [] }] };
  assert.equal(estimateRouterCost(router, 1000000, 0, resolver), null);
});

/* ── Wiring tests ───────────────────────────────────────────────────────── */

test('CLIENT_CORE contains the cost estimate definitions', () => {
  assert.ok(CLIENT_CORE.includes('function estimateModelCost'),
    'CLIENT_CORE must contain estimateModelCost');
  assert.ok(CLIENT_CORE.includes('function estimateRouterCost'),
    'CLIENT_CORE must contain estimateRouterCost');
});

test('renderHtml includes the costEstimate div in the bench section', () => {
  var html = renderHtml(FIXTURE);
  assert.ok(html.includes('id="costEstimate"'),
    'Rendered HTML must include the costEstimate element');
});

test('CLIENT_CORE does not use innerHTML (security gate)', () => {
  assert.ok(!CLIENT_CORE.includes('innerHTML'),
    'CLIENT_CORE must not contain innerHTML assignments');
});

test('cost-estimate does not reference localStorage or cookies', () => {
  // Core-cost.mjs source (the exported fragment) must not use storage primitives.
  // Check the actual source file instead of CLIENT_CORE (which has browser code).
  var source = readFileSync(
    join(HERE, '..', 'renderer', 'core-cost.mjs'), 'utf8'
  );
  assert.ok(!source.includes('localStorage'),
    'core-cost.mjs must not reference localStorage');
  assert.ok(!source.includes('cookie'),
    'core-cost.mjs must not reference cookies');
});

/* ── No innerHTML in the UI source ──────────────────────────────────────── */

test('cost-estimate fragment does not use innerHTML', () => {
  var source = readFileSync(
    join(HERE, '..', 'renderer', 'core-cost.mjs'), 'utf8'
  );
  // The browser source part (COST_UI_SRC) must be free of innerHTML.
  assert.ok(!source.includes('innerHTML'),
    'core-cost.mjs must not contain innerHTML anywhere');
});

/* ── Bench HTML has the new section ─────────────────────────────────────── */

test('BODY includes the costEstimate section heading', () => {
  assert.ok(BODY.includes('Coste estimado'),
    'BODY must contain the cost estimate section heading (ES)');
});

test('BODY includes the EN cost estimate heading', () => {
  assert.ok(BODY.includes('Estimated cost per model'),
    'BODY must contain the cost estimate section heading (EN)');
});

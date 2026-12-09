// Cost-estimate fragment of client-core.mjs (issue #669): the pure cost maths
// plus the Bench-tab "estimated cost" section (tokens × price per 1M tokens).
//
// Single-source pattern (like catalog-filter.mjs): the two pure functions
// defined below are embedded verbatim in CORE_COST via Function.prototype
// .toString(), so test/core-cost.test.mjs exercises the exact source the
// browser runs. Keep the pure functions at column 0 so toString() reproduces
// the embedded bytes. Missing or incomplete prices degrade to null ("n/a")
// instead of a partially wrong calculation.

function estimateModelCost(model, inputTokens, outputTokens) {
  if (!model || !model.cost) return null;
  if (typeof model.cost.input !== "number" || typeof model.cost.output !== "number") return null;
  if (!isFinite(model.cost.input) || !isFinite(model.cost.output)) return null;
  if (typeof inputTokens !== "number" || !isFinite(inputTokens) || inputTokens < 0) return null;
  if (typeof outputTokens !== "number" || !isFinite(outputTokens) || outputTokens < 0) return null;
  var input = (inputTokens / 1000000) * model.cost.input;
  var output = (outputTokens / 1000000) * model.cost.output;
  return { input: input, output: output, total: input + output };
}

function estimateRouterCost(router, inputTokens, outputTokens, resolveModel) {
  var routes = router && Array.isArray(router.routes) ? router.routes : [];
  var ids = [];
  var seen = {};
  routes.forEach(function (route) {
    var models = Array.isArray(route.models) ? route.models : String((route && route.models) || "").split(",");
    models.forEach(function (id) {
      var trimmed = String(id || "").trim();
      if (trimmed && !seen[trimmed]) { seen[trimmed] = true; ids.push(trimmed); }
    });
  });
  if (!ids.length) return null;
  var total = 0;
  var parts = ids.map(function (id) {
    var cost = estimateModelCost(typeof resolveModel === "function" ? resolveModel(id) : null, inputTokens, outputTokens);
    if (cost) total += cost.total;
    return { id: id, cost: cost };
  });
  var complete = parts.every(function (part) { return part.cost !== null; });
  return { total: complete ? total : null, parts: parts };
}

export { estimateModelCost, estimateRouterCost };

// Browser-side UI code, concatenated after the pure functions above.
const COST_UI_SRC = String.raw`// --- estimated cost (issue #669) --------------------------------------------

var COST_TOKENS = { input: 10000, output: 2000 };
var costModelId = "";

function costTokensField(labelEs, labelEn, key) {
  return el("label", { className: "meter", style: { gridTemplateColumns: "150px minmax(0, 1fr)" } }, [
    el("span", { className: "tiny muted", textContent: L(labelEs, labelEn) }),
    el("input", {
      type: "number", min: 0, value: COST_TOKENS[key],
      onchange: function (event) {
        var value = Number(event.target.value);
        COST_TOKENS[key] = isFinite(value) && value >= 0 ? Math.round(value) : 0;
        renderCostEstimate();
      }
    })
  ]);
}

function costResultRow(labelEs, labelEn, value) {
  return el("div", { className: "meter" }, [
    el("span", { className: "small", textContent: L(labelEs, labelEn) }),
    el("span", { className: "val mono", textContent: value === null ? "n/a" : money(value) })
  ]);
}

function renderCostEstimate() {
  var host = clear("costEstimate");
  if (!host) return;

  host.append(el("div", { className: "filters-row", style: { marginBottom: "10px" } }, [
    costTokensField("Tokens de entrada", "Input tokens", "input"),
    costTokensField("Tokens de salida", "Output tokens", "output")
  ]));

  // Per-model estimate: pick any catalog model and see what those tokens cost.
  var models = [];
  var seenIds = {};
  catalog.forEach(function (group) {
    group.models.forEach(function (model) {
      if (model.id && !seenIds[model.id]) { seenIds[model.id] = true; models.push(model); }
    });
  });
  var modelBlock = el("div", { className: "card" });
  if (!models.length) {
    modelBlock.append(el("p", { className: "small muted", textContent: L("El catálogo está vacío: no hay modelos que valorar.", "The catalog is empty: there are no models to price.") }));
  } else {
    if (!costModelId || !seenIds[costModelId]) costModelId = models[0].id;
    var picker = el("div", { className: "small", style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" } }, [
      el("span", { className: "muted", textContent: L("Modelo:", "Model:") })
    ]);
    // Issue #917 (a11y): el span «Modelo:» queda fuera del select, así que el
    // desplegable se autodescribe con aria-label (WCAG 1.3.1 / 4.1.2).
    var select = el("select", { onchange: function (event) { costModelId = event.target.value; renderCostEstimate(); }, attrs: { "aria-label": L("Modelo para la estimación de coste", "Model for the cost estimate") } });
    models.forEach(function (model) {
      var option = el("option", { value: model.id, textContent: model.label + " · " + model.id });
      if (model.id === costModelId) option.selected = true;
      select.append(option);
    });
    picker.append(select);
    modelBlock.append(picker);
    var picked = findModel(costModelId);
    var estimate = estimateModelCost(picked, COST_TOKENS.input, COST_TOKENS.output);
    if (!estimate) {
      modelBlock.append(el("p", { className: "small muted", textContent: L("Este modelo no publica un precio completo (entrada y salida), así que no se puede estimar: se muestra n/a en vez de un cálculo parcial.", "This model does not publish a complete price (input and output), so it cannot be estimated: n/a is shown instead of a partial calculation.") }));
    } else {
      modelBlock.append(costResultRow("Entrada", "Input", estimate.input));
      modelBlock.append(costResultRow("Salida", "Output", estimate.output));
      modelBlock.append(costResultRow("Total estimado", "Estimated total", estimate.total));
    }
  }
  host.append(modelBlock);

  // Per-router aggregate: session totals are not available here, so each saved
  // router shows the cost of its unique models and a simple sum.
  var routerBlock = el("div", { style: { marginTop: "10px" } });
  routerBlock.append(el("h3", { className: "mono", textContent: L("Coste por router", "Cost per router") }));
  if (!routers.length) {
    routerBlock.append(el("p", { className: "small muted", textContent: L("No hay routers guardados todavía.", "No routers saved yet.") }));
  } else {
    routers.forEach(function (router) {
      var card = el("div", { className: "card", style: { marginTop: "8px" } });
      card.append(el("h3", { className: "mono", textContent: router.displayName || router.name || "?" }));
      var result = estimateRouterCost(router, COST_TOKENS.input, COST_TOKENS.output, findModel);
      if (!result) {
        card.append(el("p", { className: "small muted", textContent: L("Este router no define modelos.", "This router does not define models.") }));
      } else {
        result.parts.forEach(function (part) {
          card.append(el("div", { className: "meter" }, [
            el("span", { className: "small mono", textContent: part.id }),
            el("span", { className: "val", textContent: part.cost ? money(part.cost.total) : "n/a" })
          ]));
        });
        card.append(el("div", { className: "meter" }, [
          el("span", { className: "small", textContent: L("Total del router", "Router total") }),
          el("span", { className: "val mono", textContent: result.total === null ? "n/a" : money(result.total) })
        ]));
        if (result.total === null) {
          card.append(el("p", { className: "tiny muted", style: { margin: "6px 0 0" },
            textContent: L("Algún modelo del router no publica precio completo: el total se muestra n/a en vez de sumar solo parte de los modelos.", "Some model in this router does not publish a complete price: the total shows n/a instead of summing only part of the models.") }));
        }
      }
      routerBlock.append(card);
    });
  }
  host.append(routerBlock);
}

langRefreshers.push(renderCostEstimate);
renderCostEstimate();
`;

const COST_DOC = "// --- estimated cost (issue #669) --------------------------------------------\n\n";

// Verbatim concatenation: the pure functions below must stay byte-identical to
// the ones exported above, so they are embedded via toString().
export const CORE_COST = COST_DOC + estimateModelCost.toString() + "\n\n" + estimateRouterCost.toString() + "\n\n" + COST_UI_SRC;

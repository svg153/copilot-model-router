// Client section "benchmarks tab" (split from renderer.mjs, issue #13).
export const CLIENT_BENCH = String.raw`// --- benchmarks tab ---------------------------------------------------------

function refreshCategoryLabels() {
  CAPABILITIES.total = L("Nota global", "Overall score");
  CAPABILITIES.reasoning = L("Razonamiento", "Reasoning");
  CAPABILITIES.coding = L("Código", "Coding");
  CAPABILITIES.agent = L("Agente y herramientas", "Agent and tools");
  CAPABILITIES.tau = L("Diálogo con herramientas (τ-bench)", "Tool dialogue (τ-bench)");
  CAPABILITIES.terminal = L("Terminal", "Terminal");
  CAPABILITIES.liveCodeBench = L("Código en vivo", "Live code");
  CAPABILITIES.education = L("Educación", "Education");
  CAPABILITIES.medical = L("Medicina", "Medicine");
  CAPABILITIES.finance = L("Finanzas", "Finance");
  CAPABILITIES.law = L("Legal", "Legal");
  CAPABILITIES.language = L("Idioma", "Language");
}
refreshCategoryLabels();
langRefreshers.push(refreshCategoryLabels);

function bar(value, max) {
  var pct = Math.max(0, Math.min(100, (value / (max || 100)) * 100));
  return el("span", { className: "bar" }, [el("i", { style: { width: pct + "%" } })]);
}

function renderRecommendations() {
  var host = clear("recs");
  var agents = (state.subagents && state.subagents.agents) || {};

  ROLE_PLAYBOOK.forEach(function (playbook) {
    var ranked = rankFor(playbook);
    var best = ranked[0];
    if (!best) return; // empty catalog: nothing to recommend yet
    var entry = agents[playbook.type] || {};
    var pinned = entry.model || null;
    var pinnedEffort = entry.effortLevel || "";
    var pinnedModel = pinned ? findModel(pinned) : null;
    var matches = pinned === best.model.id;
    var bestEfforts = effortOptionsFor(best.model.id);
    // Effort about to be pinned with the recommended model; starts from what
    // is already fixed so the card shows the real current state.
    var chosenEffort = matches ? pinnedEffort : "";

    var card = el("div", { className: "card" + (matches ? " mine" : "") }, [
      el("h3", { className: "mono", textContent: playbook.type }),
      el("p", { className: "what", textContent: playbook.what }),
      el("div", { className: "pick" }, [
        el("span", { className: "who", textContent: best.model.label }),
        el("span", { className: "score " + (best.score >= 75 ? "tone-good" : best.score >= 50 ? "tone-mid" : "tone-bad"), textContent: num(best.score, 0) + L(" / 100 de encaje", " / 100 fit") })
      ]),
      bar(best.score, 100),
      el("p", { className: "tiny muted", style: { margin: "6px 0 8px" },
        textContent: vendorOf(best.model) + " · " + (best.capabilityRaw === null ? L("sin benchmark público", "no public benchmark") : L("calidad media ", "median quality ") + num(best.capabilityRaw) + L(" en ", " on ") + playbook.keys.join(" + ")) +
          " · " + (best.model.external ? money(best.model.blendedCost) + "/1M" : L("categoría ", "category ") + (TIER_LABEL[best.model.tier] || "?")) })
    ]);

    if (best.estimated) {
      card.append(el("p", { className: "tiny warn-line", style: { margin: "0 0 8px" },
        textContent: L("Sin datos públicos de calidad para este modelo: la puntuación sale de precio y velocidad, así que trátala como una apuesta, no como una medida.", "No public quality data for this model: the score comes from price and speed, so treat it as a bet, not a measurement.") }));
    }

    var others = ranked.slice(1, 4).map(function (row) {
      return el("div", { className: "meter", style: { gridTemplateColumns: "1fr 90px 34px" } }, [
        el("span", { className: "small", textContent: row.model.label + (row.estimated ? L(" (sin datos)", " (no data)") : "") }),
        bar(row.score, 100),
        el("span", { className: "val", textContent: num(row.score, 0) })
      ]);
    });
    card.append(el("div", { style: { marginTop: "10px" } }, others));

    card.append(el("p", { className: "tiny muted", style: { margin: "8px 0 10px" }, textContent: playbook.why }));

    var pinLine = el("div", { className: "small" }, [
      el("span", { className: "muted", textContent: L("Fijado ahora: ", "Pinned now: ") }),
      el("span", { className: "mono", textContent: pinned || L("(sin definir)", "(not set)") })
    ]);
    if (pinnedEffort) pinLine.append(el("span", { className: "mono", textContent: " · " + pinnedEffort }));
    if (pinnedModel && !pinnedModel.external && !best.model.external && typeof pinnedModel.blendedCost === "number" && typeof best.model.blendedCost === "number" && best.model.blendedCost > 0) {
      var factor = pinnedModel.blendedCost / best.model.blendedCost;
      if (factor >= 1.6) {
        card.append(el("p", { className: "tiny", style: { margin: "4px 0 0" },
          textContent: L("Ojo: el modelo que tienes fijado cuesta unas ", "Note: the model you have pinned costs about ") + factor.toFixed(1) + L(" veces más por token que el recomendado.", " times more per token than the recommended one.") }));
      }
    }
    card.append(pinLine);

    // Effort travels with the pin: the recommended model is only half the
    // decision, and the same levels as the routing tab apply here.
    var effortRow = el("div", { className: "small", style: { display: "flex", alignItems: "center", gap: "8px", marginTop: "8px" } }, [
      el("span", { className: "muted", textContent: L("Esfuerzo:", "Effort:") })
    ]);
    effortRow.append(selectFrom(bestEfforts, chosenEffort, function (value) {
      chosenEffort = value;
      paintActions();
    }));
    card.append(effortRow);

    var actions = el("div");
    function paintActions() {
      actions.replaceChildren();
      if (matches && chosenEffort === pinnedEffort) {
        actions.append(el("p", { className: "tiny", style: { margin: "8px 0 0" },
          textContent: pinnedEffort ? L("Ya coincide: modelo y esfuerzo fijados.", "Already matches: model and effort pinned.") : L("Ya coincide con la recomendación.", "Already matches the recommendation.") }));
        return;
      }
      actions.append(el("button", {
        className: "mini primary", style: { marginTop: "8px" },
        textContent: L("Fijar ", "Pin ") + best.model.label + (chosenEffort ? " · " + chosenEffort : ""),
        onclick: function () {
          var next = Object.assign({}, agents[playbook.type] || {}, { model: best.model.id });
          if (chosenEffort) next.effortLevel = chosenEffort; else delete next.effortLevel;
          agents[playbook.type] = next;
          state.subagents.agents = agents;
          markDirty();
          renderRecommendations();
          renderSubagents();
        }
      }));
    }
    paintActions();
    card.append(actions);

    host.append(card);
  });
}

/**
 * Leaderboard rows plus the models you can actually pick that the leaderboard
 * never scored directly but whose family supplied an estimate. Without the
 * second half a filtered table can come back empty for a model you are able to
 * choose, which reads as missing data rather than as a gap in the source.
 */
function scoredRows() {
  var rows = benchRows.slice();
  var seen = {};
  benchRows.forEach(function (row) { seen[row.id] = true; });
  allModels().forEach(function (model) {
    var key = modelKey(model);
    if (seen[key] || !model.bench || typeof model.bench.total !== "number") return;
    seen[key] = true;
    rows.push({
      id: key,
      label: model.label || key,
      vendor: model.vendor || null,
      tier: model.tier || null,
      blendedCost: typeof model.blendedCost === "number" ? model.blendedCost : null,
      context: model.context || null,
      releaseDate: model.releaseDate || null,
      reasoning: model.reasoning || null,
      bench: model.bench,
      rank: model.rank || null,
      speed: model.speed || null,
      latencyS: typeof model.latencyS === "number" ? model.latencyS : null,
      sources: model.sources || [],
      estimated: model.benchEstimated === true,
      note: model.benchNote || null
    });
  });
  return rows;
}

`;

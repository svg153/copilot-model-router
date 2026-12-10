// Client section "routing tab" (split from renderer.mjs, issue #13).
export const CLIENT_ROUTING = String.raw`// --- routing tab ------------------------------------------------------------

/** Model IDs currently pinned to a role or subagent; they head the picker. */
function modelPickedIds() {
  var ids = [];
  var roles = state.roles || {};
  ["orchestrate", "plan", "execute", "verify"].forEach(function (role) {
    var m = roles[role] && roles[role].model;
    if (m && !ids.includes(m)) ids.push(m);
  });
  var agents = (state.subagents && state.subagents.agents) || {};
  Object.keys(agents).forEach(function (type) {
    var m = agents[type] && agents[type].model;
    if (m && !ids.includes(m)) ids.push(m);
  });
  return ids;
}

/**
 * Disparador compacto del selector de modelo: en vez de un <select> con
 * cientos de opciones, un botón con el modelo actual que abre un modal
 * buscador (openModelPicker, modo único). El título muestra el ID completo.
 */
function modelSelect(current, onChange) {
  var model = current ? findModel(current) : null;
  var text = !current ? L("(sin fijar)", "(not pinned)")
    : model ? model.label + "  ·  " + vendorOf(model)
    : current + "  ·  " + L("(no está en el catálogo)", "(not in the catalog)");
  return el("button", {
    type: "button",
    className: "mpk" + (current ? "" : " mpk-empty"),
    title: current ? current : L("Elegir un modelo", "Choose a model"),
    attrs: { "aria-haspopup": "dialog" },
    onclick: function () {
      openModelPicker({
        title: L("Elegir modelo", "Choose model"),
        single: true,
        current: current,
        getList: function () { return [current]; },
        onPick: function (id) { onChange(id); }
      });
    }
  }, [
    el("span", { className: "mpk-label", textContent: text }),
    el("span", { className: "mpk-caret", textContent: "▾", attrs: { "aria-hidden": "true" } })
  ]);
}

// Issue #897: «label» opcional fija el aria-label del select. Los selects del
// tab de enrutado no tienen <label> asociado en el DOM, así que cada uno se
// autodescribe con un aria-label bilingüe que incluye el contexto de la fila
// (rol o subagente).
function selectFrom(values, current, onChange, label) {
  var select = el("select", {
    onchange: function (event) { onChange(event.target.value); },
    attrs: label ? { "aria-label": label } : null
  });
  var found = false;
  values.forEach(function (value) {
    var option = el("option", { value: value, textContent: value });
    if (value === current) { option.selected = true; found = true; }
    select.append(option);
  });
  if (!found) select.prepend(el("option", { value: "", textContent: L("(sin definir)", "(not defined)"), selected: true }));
  return select;
}

// --- model picker ------------------------------------------------------------

/**
 * Modal de elección de modelos con buscador, agrupado por proveedor y con el
 * grupo «Mis fijados» delante (los modelos ya fijados en la config). Dos modos:
 *  - múltiple (fallbacks): getList/onAdd/onRemove; un clic añade, otro quita.
 *  - único (fijar modelo): single + onPick; un clic elige, marca ✓ y cierra.
 * El buscador filtra por nombre, ID exacto, fabricante y proveedor. Se cierra
 * con ✕, fondo o ESC, y devuelve el foco al disparador. Trampa de foco con Tab.
 */
function openModelPicker(opts) {
  var single = !!opts.single;
  var getList = opts.getList || function () { return []; };
  var rows = [];
  var groups = [];
  var lastFocus = null;
  try { lastFocus = document.activeElement; } catch (_) {}

  var onKey = function (event) {
    if (event.key === "Escape") { detach(); return; }
    if (event.key !== "Tab") return;
    var f = modal.querySelectorAll("button, input");
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  };
  var detach = function () {
    try { document.removeEventListener("keydown", onKey); } catch (_) {}
    try { if (back.parentNode) back.parentNode.removeChild(back); } catch (_) { back.style.display = "none"; }
    try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch (_) {}
  };

  var back = el("div", { className: "fb-backdrop", onclick: function (event) { if (event.target === back) detach(); } });
  var modal = el("div", {
    className: "fb-modal",
    attrs: { role: "dialog", "aria-modal": "true", "aria-label": opts.title }
  });
  modal.append(el("div", { className: "fb-modal-head" }, [
    el("strong", { className: "fb-modal-title", textContent: opts.title }),
    el("button", { type: "button", className: "fb-modal-close", textContent: "✕", title: L("Cerrar", "Close"), attrs: { "aria-label": L("Cerrar catálogo", "Close catalog") }, onclick: detach })
  ]));
  var count = el("span", { className: "fb-count" });
  var search = el("input", {
    type: "text",
    placeholder: L("Buscar por nombre, ID o fabricante…", "Search by name, ID, or vendor…"),
    attrs: { "aria-label": L("Buscar modelos", "Search models") }
  });
  modal.append(el("div", { className: "fb-search" }, [search, count]));

  var refreshMarks = function () {
    var cur = getList();
    rows.forEach(function (r) {
      var on = cur.includes(r.id);
      r.mark.textContent = on ? "✓" : "";
      if (on) r.row.classList.add("fb-on"); else r.row.classList.remove("fb-on");
      if (!single) {
        r.row.setAttribute("aria-pressed", on ? "true" : "false");
        r.row.title = on ? L("Quitar ", "Remove ") + r.id + L(" del fallback", " from the fallback") : L("Añadir ", "Add ") + r.id + L(" al fallback", " to the fallback");
      }
    });
  };

  var addGroup = function (titleText) {
    var g = el("div", { className: "fb-group", textContent: titleText });
    g._rows = [];
    g._hay = titleText.toLowerCase();
    modal.append(g);
    groups.push(g);
    return g;
  };
  var addRow = function (model, g) {
    // El meta muestra fabricante y TIER de coste (no esfuerzo), nunca el
    // ID abreviado: va en su propia línea mono para poder verificarlo.
    var cost = model.tier === "byok" ? L("coste externo", "external cost") : L("coste ", "cost ") + (TIER_LABEL[model.tier] || "?");
    var mark = el("span", { className: "fb-mark", textContent: "" });
    var row = el("button", {
      type: "button",
      className: "fb-opt",
      title: model.id,
      attrs: single ? {} : { "aria-pressed": "false" },
      onclick: function () {
        if (single) { opts.onPick(model.id); detach(); return; }
        if (getList().includes(model.id)) { if (opts.onRemove) opts.onRemove(model.id); }
        else { opts.onAdd(model.id); }
        refreshMarks();
      }
    }, [
      el("span", { className: "fb-opt-main" }, [
        el("span", { className: "fb-opt-name", textContent: model.label }),
        el("span", { className: "fb-opt-id mono", textContent: model.id })
      ]),
      el("span", { className: "fb-opt-meta", textContent: vendorOf(model) + "  ·  " + cost }),
      mark
    ]);
    var entry = {
      id: model.id, row: row, mark: mark, group: g,
      hay: (model.label + " " + model.id + " " + vendorOf(model) + " " + g._hay).toLowerCase()
    };
    rows.push(entry);
    g._rows.push(entry);
    modal.append(row);
  };

  var pinnedIds = modelPickedIds();
  var byId = {};
  allModels().forEach(function (m) { byId[m.id] = m; });
  var inPinned = {};
  if (pinnedIds.length) {
    var pg = addGroup(L("Mis fijados", "My pinned"));
    pinnedIds.forEach(function (id) {
      var m = byId[id];
      if (!m) return;
      inPinned[id] = true;
      addRow(m, pg);
    });
    if (!pg._rows.length) modal.removeChild(pg);
  }
  catalog.forEach(function (group) {
    var g = addGroup(group.label + (group.id === "copilot" ? "" : L(" (clave propia)", " (own key)")));
    group.models.forEach(function (model) {
      if (inPinned[model.id]) return;
      addRow(model, g);
    });
    if (!g._rows.length) modal.removeChild(g);
  });
  groups = groups.filter(function (g) { return g.parentNode; });
  if (!rows.length) modal.append(el("div", { className: "fb-empty", textContent: L("No hay modelos en el catálogo. Recarga con el botón «Actualizar modelos».", "No models in the catalog. Reload with the «Update models» button.") }));

  var applyFilter = function () {
    var q = search.value.trim().toLowerCase();
    var shown = 0;
    rows.forEach(function (r) {
      var hit = !q || r.hay.includes(q);
      if (hit) r.row.classList.remove("fb-hide"); else r.row.classList.add("fb-hide");
      if (hit) shown++;
    });
    groups.forEach(function (g) {
      var any = g._rows.some(function (r) { return r.hay.includes(q); });
      if (any) g.classList.remove("fb-hide"); else g.classList.add("fb-hide");
    });
    count.textContent = rows.length
      ? (shown === rows.length ? rows.length + (rows.length === 1 ? L(" modelo", " model") : L(" modelos", " models")) : shown + L(" de ", " of ") + rows.length)
      : "";
  };
  search.oninput = applyFilter;

  if (single && opts.current) {
    modal.append(el("div", { className: "fb-foot" }, [
      el("button", {
        type: "button", className: "toggle",
        textContent: L("Quitar el fijado (dejar sin modelo)", "Remove the pin (leave without a model)"),
        onclick: function () { opts.onPick(""); detach(); }
      })
    ]));
  }

  back.append(modal);
  document.body.append(back);
  try { document.addEventListener("keydown", onKey); } catch (_) {}
  refreshMarks();
  applyFilter();
  try {
    if (rows.length) { search.focus(); }
    else { var t = modal.querySelector(".fb-modal-close"); if (t) t.focus(); }
  } catch (_) {}
  return detach;
}

/** Compat: apertura del picker en modo múltiple para cadenas de fallback. */
function openFallbackPicker(titleText, getList, onAdd, onRemove) {
  return openModelPicker({ title: titleText, getList: getList, onAdd: onAdd, onRemove: onRemove });
}

/**
 * Chip de un eslabón de la cadena de fallback: posición, nombre, flecha para
 * subir en el orden de intento y ✕ para quitarlo.
 */
function fallbackChip(idx, total, id, onMove, onRemove) {
  var model = findModel(id);
  var name = model ? model.label : id;
  return el("span", { className: "fb-chip", title: id }, [
    el("b", { className: "fb-pos", textContent: String(idx + 1) }),
    el("span", { className: "fb-name", textContent: name }),
    idx > 0 ? el("button", { type: "button", className: "fb-btn", textContent: "↑", title: L("Subir en la cadena", "Move up the chain"), attrs: { "aria-label": L("Subir ", "Move up ") + name + L(" en la cadena de fallback", " in the fallback chain") }, onclick: function () { onMove(idx, idx - 1); } }) : null,
    idx < total - 1 ? el("button", { type: "button", className: "fb-btn", textContent: "↓", title: L("Bajar en la cadena", "Move down the chain"), attrs: { "aria-label": L("Bajar ", "Move down ") + name + L(" en la cadena de fallback", " in the fallback chain") }, onclick: function () { onMove(idx, idx + 1); } }) : null,
    el("button", { type: "button", className: "fb-btn fb-x", textContent: "✕", title: L("Quitar", "Remove"), attrs: { "aria-label": L("Quitar ", "Remove ") + name + L(" del fallback", " from the fallback") }, onclick: onRemove })
  ]);
}

function fallbackRow(labelWidth, host, getList, render, updater) {
  var list = getList();
  var row = el("div", { className: "meter", style: { gridTemplateColumns: labelWidth + " minmax(0, 1fr)", marginTop: "2px" } });
  var wrap = el("div", { className: "fb-chain" });
  list.forEach(function (fbModel, idx) {
    wrap.append(fallbackChip(idx, list.length, fbModel, function (from, to) {
      var next = list.slice();
      var tmp = next[from];
      next[from] = next[to];
      next[to] = tmp;
      updater(next);
      render();
    }, function () {
      updater(list.filter(function (_, i) { return i !== idx; }));
      render();
    }));
  });
  wrap.append(el("button", {
    type: "button",
    className: "fb-add",
    textContent: list.length ? L("+ añadir", "+ add") : L("+ elegir modelos", "+ choose models"),
    title: L("Abrir el catálogo para elegir modelos de fallback", "Open the catalog to choose fallback models"),
    onclick: function () {
      openFallbackPicker(L("Modelos de fallback", "Fallback models"), getList, function (id) {
        updater(getList().concat([id]));
        render();
      }, function (id) {
        updater(getList().filter(function (x) { return x !== id; }));
        render();
      });
    }
  }));
  row.append(el("span", { className: "tiny muted", textContent: "  └─ fallback" }), wrap);
  host.append(row);
}

function renderRoles() {
  var host = clear("roles");
  ["orchestrate", "plan", "execute", "verify"].forEach(function (role) {
    var entry = (state.roles && state.roles[role]) || {};
    // Si el esfuerzo guardado no lo admite el modelo (config previa), se limpia al renderizar.
    if (entry.effort && !effortOptionsFor(entry.model).includes(entry.effort)) {
      entry = Object.assign({}, entry);
      delete entry.effort;
      state.roles[role] = entry;
    }
    var row = el("div", { className: "meter", style: { gridTemplateColumns: "100px minmax(0, 2.2fr) minmax(0, 1fr)" } }, [
      el("strong", { textContent: role }),
      modelSelect(entry.model, function (value) {
        var next = Object.assign({}, state.roles[role], { model: value });
        var options = effortOptionsFor(value);
        if (next.effort && !options.includes(next.effort)) delete next.effort;
        state.roles[role] = next;
        markDirty();
        renderRoles();
      }),
      selectFrom(effortOptionsFor(entry.model), entry.effort, function (value) {
        state.roles[role] = Object.assign({}, state.roles[role], { effort: value });
        markDirty();
      }, L("Esfuerzo del rol ", "Effort for role ") + role)
    ]);
    host.append(row);

    // Cadena de fallback: botón "+" con modal de catálogo + chips reordenables
    fallbackRow("100px", host, function () {
      return (state.roles[role] && state.roles[role].fallback) || [];
    }, renderRoles, function (next) {
      var updated = Object.assign({}, state.roles[role]);
      if (next.length) updated.fallback = next; else delete updated.fallback;
      state.roles[role] = updated;
      markDirty();
    });
  });
}

function renderSubagents() {
  var host = clear("subagents");
  var agents = (state.subagents && state.subagents.agents) || {};

  // Issue #897: estos encabezados son spans sueltos de una rejilla CSS (no son
  // <th> de una tabla, así que «scope» no aplica). Cada control de las filas ya
  // se autodescribe con su aria-label bilingüe, así que los encabezados se
  // marcan aria-hidden para que los lectores de pantalla no anuncien columnas
  // huérfanas: la información ya viaja en el nombre accesible de cada control.
  var head = el("div", { className: "meter", style: { gridTemplateColumns: "150px minmax(0, 2.2fr) 92px 118px" }, attrs: { "aria-hidden": "true" } }, [
    el("span", { className: "tiny muted", textContent: L("Subagente", "Subagent") }),
    el("span", { className: "tiny muted", textContent: L("Modelo fijado", "Pinned model") }),
    el("span", { className: "tiny muted", textContent: L("Esfuerzo", "Effort") }),
    el("span", { className: "tiny muted", textContent: L("Exigencia", "Requirement") })
  ]);
  host.append(head);

  subagentTypes.forEach(function (type) {
    var entry = agents[type] || {};
    if (entry.effortLevel && !effortOptionsFor(entry.model).includes(entry.effortLevel)) {
      entry = Object.assign({}, entry);
      delete entry.effortLevel;
      agents[type] = entry;
      state.subagents.agents = agents;
    }
    var row = el("div", { className: "meter", style: { gridTemplateColumns: "150px minmax(0, 2.2fr) 92px 118px" } }, [
      el("span", { className: "mono", textContent: type }),
      modelSelect(entry.model, function (value) {
        var next = Object.assign({}, entry, { model: value });
        var options = effortOptionsFor(value);
        if (next.effortLevel && !options.includes(next.effortLevel)) delete next.effortLevel;
        agents[type] = next;
        state.subagents.agents = agents;
        markDirty();
        renderSubagents();
        renderRecommendations();
      }),
      selectFrom(effortOptionsFor(entry.model), entry.effortLevel, function (value) {
        agents[type] = Object.assign({}, entry, { effortLevel: value });
        state.subagents.agents = agents;
        markDirty();
      }, L("Esfuerzo del subagente ", "Effort for subagent ") + type),
      selectFrom(modelPolicies.concat(["inherit"]), entry.modelPolicy, function (value) {
        var next = Object.assign({}, entry);
        if (value === "inherit") delete next.modelPolicy; else next.modelPolicy = value;
        agents[type] = next;
        state.subagents.agents = agents;
        markDirty();
      }, L("Exigencia del subagente ", "Requirement for subagent ") + type)
    ]);
    host.append(row);

      // Cadena de fallback: botón "+" con modal de catálogo + chips reordenables
      fallbackRow("150px", host, function () {
        return (agents[type] && agents[type].fallback) || [];
      }, renderSubagents, function (next) {
        var updated = Object.assign({}, agents[type] || {});
        if (next.length) updated.fallback = next; else delete updated.fallback;
        agents[type] = updated;
        state.subagents.agents = agents;
        markDirty();
      });
    });

  host.append(el("div", { className: "meter", style: { gridTemplateColumns: "150px minmax(0, 2.2fr) 92px 118px" } }, [
    el("label", { className: "mono", textContent: "maxConcurrency", attrs: { for: "maxConcurrencyInput" } }),
    el("input", {
      id: "maxConcurrencyInput",
      type: "number", min: 1, max: 16, value: (state.subagents && state.subagents.maxConcurrency) || 4,
      onchange: function (event) {
        state.subagents.maxConcurrency = Math.max(1, Math.min(16, Number(event.target.value) || 1));
        markDirty();
      }
    })
  ]));
}

function defs(hostId, entries) {
  var host = clear(hostId);
  entries.forEach(function (pair) {
    host.append(el("dt", { textContent: pair[0] }));
    var dd = el("dd");
    if (pair[2]) {
      dd.append(document.createTextNode(pair[1] + " "));
      dd.append(el("a", { href: pair[2], target: "_blank", rel: "noreferrer noopener", textContent: pair[2] }));
    } else {
      dd.textContent = pair[1];
    }
    host.append(dd);
  });
}

/**
 * Normalized parts of a failover trail (issue #877 contract, mirrored inline):
 * only non-empty strings, the attempts' "error" field is always discarded and
 * missing values stay null so callers can paint «n/a» without breaking layout.
 */
function failoverTrailParts(raw) {
  var servedBy = null;
  var fallbackUsed = null;
  var attempts = null;
  if (raw && typeof raw === "object") {
    if (typeof raw.servedBy === "string" && raw.servedBy.trim()) servedBy = raw.servedBy.trim();
    if (raw.fallbackUsed === true || raw.fallbackUsed === false) fallbackUsed = raw.fallbackUsed;
    if (Array.isArray(raw.attempts)) {
      var cleaned = [];
      raw.attempts.forEach(function (entry) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
        if (typeof entry.model === "string" && entry.model.trim() && typeof entry.outcome === "string" && entry.outcome.trim()) {
          cleaned.push({ model: entry.model.trim(), outcome: entry.outcome.trim() });
        }
      });
      if (cleaned.length) attempts = cleaned;
    }
  }
  return { servedBy: servedBy, fallbackUsed: fallbackUsed, attempts: attempts };
}

/**
 * Trail de failover del último resultado de enrutado reportado (issue #877):
 * qué modelo sirvió, si se usó la cadena de fallback y los intentos. El
 * contrato puro vive en renderer/failover-trail.mjs y se refleja aquí inline
 * (como client-sse.mjs con message-contract.mjs); las partes normalizadas se
 * comparten con el panel de salud (issue #890). Sin sinks HTML crudos: filas
 * vía defs()/el()/textContent.
 */
function renderFailoverTrail() {
  var parts = failoverTrailParts(failoverTrail);
  var na = "n/a";
  defs("failoverTrail", [
    [L("Servido por", "Served by"), parts.servedBy === null ? na : parts.servedBy],
    [L("Fallback usado", "Fallback used"), parts.fallbackUsed === null ? na : (parts.fallbackUsed ? L("sí", "yes") : L("no", "no"))],
    [L("Intentos", "Attempts"), parts.attempts === null ? na : parts.attempts.map(function (a) { return a.model + ": " + a.outcome; }).join(", ")]
  ]);
}

/**
 * Panel «Salud» de routers (issue #890): drift de los routers guardados
 * (GET /routers/drift), pins activos (estado local), último trail de failover
 * (BOOT.failoverTrail, reutiliza el contrato de #877) y métricas
 * (GET /routers/metrics). El contrato puro vive en
 * renderer/router-health.mjs y se refleja aquí inline con el mismo patrón:
 * solo cadenas, datos ausentes como «n/a» y filas vía defs()/textContent —
 * nunca innerHTML.
 */
function routerHealthPins() {
  var pins = [];
  var roles = state.roles || {};
  ["orchestrate", "plan", "execute", "verify"].forEach(function (role) {
    var m = roles[role] && typeof roles[role].model === "string" ? roles[role].model.trim() : "";
    if (m) pins.push(role + ": " + m);
  });
  var agents = (state.subagents && state.subagents.agents) || {};
  Object.keys(agents).forEach(function (type) {
    var m = agents[type] && typeof agents[type].model === "string" ? agents[type].model.trim() : "";
    if (m) pins.push(type + ": " + m);
  });
  return pins;
}

function routerHealthDriftText(drift) {
  var na = "n/a";
  if (!drift || typeof drift !== "object" || Array.isArray(drift)) return na;
  if (drift.checked !== true) return L("sin comprobar (catálogo vacío)", "unchecked (empty catalog)");
  var stale = Array.isArray(drift.stale) ? drift.stale : [];
  if (!stale.length) return L("sin ids obsoletos", "no stale ids");
  var parts = [];
  stale.forEach(function (report) {
    if (!report || typeof report !== "object" || Array.isArray(report)) return;
    var name = typeof report.name === "string" && report.name.trim() ? report.name.trim() : "?";
    var ids = [];
    (Array.isArray(report.staleIds) ? report.staleIds : []).forEach(function (entry) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      if (typeof entry.id === "string" && entry.id.trim()) {
        ids.push(entry.id.trim() + (entry.reason === "unknown" || entry.reason === "ambiguous" ? " (" + entry.reason + ")" : ""));
      }
    });
    parts.push(ids.length ? name + ": " + ids.join(", ") : name);
  });
  return parts.length ? parts.join(" · ") : L("sin ids obsoletos", "no stale ids");
}

function routerHealthMetricsText(metrics) {
  var na = "n/a";
  var snapshot = metrics && typeof metrics === "object" && !Array.isArray(metrics) ? metrics : {};
  var inner = snapshot.metrics && typeof snapshot.metrics === "object" && !Array.isArray(snapshot.metrics) ? snapshot.metrics : {};
  var totals = inner.totals && typeof inner.totals === "object" && !Array.isArray(inner.totals) ? inner.totals : null;
  if (!totals) return na;
  function count(kind) { return Number.isInteger(totals[kind]) && totals[kind] >= 0 ? totals[kind] : 0; }
  var routerCount = inner.routers && typeof inner.routers === "object" && !Array.isArray(inner.routers) ? Object.keys(inner.routers).length : 0;
  return L(
    "aplicar OK: " + count("applyOk") + " · fallo al aplicar: " + count("applyFail") + " · importar OK: " + count("importOk") + " · deshacer OK: " + count("undoOk") + " · routers: " + routerCount,
    "apply OK: " + count("applyOk") + " · apply fail: " + count("applyFail") + " · import OK: " + count("importOk") + " · undo OK: " + count("undoOk") + " · routers: " + routerCount
  );
}

function routerHealthTrailText(raw) {
  var na = "n/a";
  var parts = failoverTrailParts(raw);
  return [
    L("Servido por", "Served by") + ": " + (parts.servedBy === null ? na : parts.servedBy),
    L("Fallback usado", "Fallback used") + ": " + (parts.fallbackUsed === null ? na : (parts.fallbackUsed ? L("sí", "yes") : L("no", "no"))),
    L("Intentos", "Attempts") + ": " + (parts.attempts === null ? na : parts.attempts.map(function (a) { return a.model + ": " + a.outcome; }).join(", "))
  ].join(" · ");
}

function renderRouterHealth() {
  var pins = routerHealthPins();
  defs("routerHealth", [
    [L("Drift de routers", "Router drift"), routerHealthDriftText(routerHealthDrift)],
    [L("Pins activos", "Active pins"), pins.length ? pins.join(", ") : L("(sin pins)", "(no pins)")],
    [L("Último failover", "Last failover"), routerHealthTrailText(failoverTrail)],
    [L("Métricas", "Metrics"), routerHealthMetricsText(routerHealthMetrics)]
  ]);
}

/**
 * Panel «Historial» de routers (issue #915): el registro durable de cambios
 * del router (GET /routers/history, token-guarded) como filas { at, event,
 * router }, más reciente primero, más una línea resumen con el cap del store
 * y los niveles de deshacer que «Restaurar» puede revolver. El contrato puro
 * vive en renderer/router-history.mjs y se refleja aquí inline con el mismo
 * patrón que el panel de salud (issue #890): solo cadenas, datos ausentes
 * como «n/a» y filas vía clear()/el()/textContent — nunca innerHTML.
 */
function routerHistoryClean(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function routerHistoryRows(payload) {
  var root = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  var entries = Array.isArray(root.entries) ? root.entries : [];
  var rows = [];
  entries.forEach(function (entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
    rows.push({
      at: routerHistoryClean(entry.at) || "",
      event: routerHistoryClean(entry.event) || "",
      router: routerHistoryClean(entry.router)
    });
  });
  return rows;
}

function routerHistorySummaryText(payload, rows) {
  var root = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  if (!rows.length) return L("sin entradas todavía", "no entries yet");
  var persistence = root.persistence && typeof root.persistence === "object" && !Array.isArray(root.persistence) ? root.persistence : {};
  var cap = Number.isInteger(persistence.cap) && persistence.cap >= 0 ? persistence.cap : null;
  var undos = Number.isInteger(root.undos) && root.undos >= 0 ? root.undos : null;
  var parts = [rows.length + " " + (rows.length === 1 ? L("entrada", "entry") : L("entradas", "entries"))];
  if (cap !== null) parts.push(L("límite ", "cap ") + cap);
  if (undos !== null) parts.push(undos + " " + L("nivel(es) de deshacer disponibles", "undo level(s) available"));
  return parts.join(" · ");
}

function renderRouterHistory() {
  var rows = routerHistoryRows(routerHistory);
  var host = clear("routerHistoryList");
  if (host) {
    if (!rows.length) {
      host.append(el("li", {
        className: "sub",
        textContent: L("Sin entradas todavía: guarda, importa o aplica un router y pulsa «Actualizar historial».", "No entries yet: save, import or apply a router, then press «Refresh history».")
      }));
    } else {
      rows.forEach(function (row) {
        host.append(el("li", {
          textContent: (row.at || "n/a") + " · " + (row.event || "n/a") + (row.router ? " · router: " + row.router : "")
        }));
      });
    }
  }
  var status = document.getElementById("routerHistoryStatus");
  if (status) status.textContent = routerHistorySummaryText(routerHistory, rows);
}

function renderRoutingDefs() {
  defs("routingDefs", [
    [L("Modelo", "Model"), L("Qué modelo atiende ese papel. El botón abre un buscador sobre el catálogo: escribe nombre, ID o fabricante, y el grupo «Mis fijados» coloca delante los modelos que ya usas en otra fila. Los del plan de Copilot consumen tu cuota; los de clave propia se facturan aparte.", "Which model serves that role. The button opens a search over the catalog: type a name, ID, or vendor, and the «My pinned» group surfaces the models you already use in another row. Copilot plan models consume your quota; own-key models are billed separately.")],
    [L("Esfuerzo", "Effort") + " (effort)", L("Cuánto tiempo de cómputo dedica el modelo a pensar antes de responder. Subirlo mejora los problemas difíciles y encarece cada llamada; bajarlo responde antes y gasta menos. El desplegable solo ofrece los niveles que admite el modelo elegido; si cambias de modelo y el nivel guardado ya no es válido, se deja sin definir. Niveles globales: ", "How much compute time the model spends thinking before answering. Raising it improves hard problems and raises the cost of each call; lowering it answers sooner and spends less. The dropdown only offers the levels the chosen model supports; if you change models and the saved level is no longer valid, it is left undefined. Global levels: ") +
      effortLevels.join(" · ") + "."],
    ["Fallback", L("Lista de modelos secundarios, en orden de intento. Pulsa «+ añadir» para abrir el catálogo con buscador (agrupado por proveedor, con «Mis fijados» delante): un clic añade el modelo al final de la cadena y una ✓ marca los que ya están; ✕, ESC o pulsar el fondo cierran el modal. En los chips, las flechas ↑↓ cambian el orden y ✕ lo quita. Si el modelo principal no está disponible, el runtime intenta los de esta lista en orden.", "List of secondary models, in attempt order. Press «+ add» to open the searchable catalog (grouped by provider, with «My pinned» first): one click adds the model to the end of the chain and a ✓ marks those already present; ✕, ESC, or clicking the backdrop closes the modal. On the chips, the ↑↓ arrows change the order and ✕ removes. If the primary model is unavailable, the runtime tries the ones in this list in order.")],
    [L("Exigencia", "Requirement") + " (modelPolicy) — required", L("El modelo fijado es obligatorio. Si alguien pide otro modelo para ese subagente, se rechaza. Es lo que impide que una llamada suelta escale a un modelo premium.", "The pinned model is mandatory. If someone requests another model for that subagent, it is rejected. This is what stops a loose call from escalating to a premium model.")],
    [L("Exigencia", "Requirement") + " (modelPolicy) — preferred", L("El modelo fijado es solo la opción por defecto: una petición explícita de otro modelo gana. Úsalo cuando quieras una sugerencia, no una regla.", "The pinned model is only the default: an explicit request for another model wins. Use it when you want a suggestion, not a rule.")],
    [L("Exigencia", "Requirement") + " (modelPolicy) — inherit", L("Sin opinión propia: se aplica lo que tenga configurado el runtime. Es el valor que se escribe cuando eliges esta opción.", "No opinion of its own: whatever the runtime has configured applies. This is the value written when you choose this option.")],
    ["maxConcurrency", L("Cuántos subagentes pueden ejecutarse a la vez. Más alto termina antes y dispara el gasto; más bajo es más barato y más lento.", "How many subagents can run at once. Higher finishes sooner and spikes spend; lower is cheaper and slower.")]
  ]);
}

// --- issue #916: routing.json import with dry-run preview --------------------

var routingImportRevision = "";

function setRoutingImportStatus(text, tone) {
  var status = document.getElementById("routingImportStatus");
  if (!status) return;
  status.textContent = text;
  status.dataset.tone = tone || "";
}

function setRoutingImportApplyEnabled(enabled) {
  var apply = document.getElementById("routingImportApply");
  if (apply) apply.disabled = !enabled;
}

function renderRoutingImportDiff(preview) {
  var host = document.getElementById("routingImportDiff");
  if (!host) return;
  while (host.firstChild) host.removeChild(host.firstChild);
  if (!preview || !preview.changes || !preview.changes.length) {
    var same = document.createElement("p");
    same.className = "sub";
    same.textContent = L("El documento importado no cambia ningún ajuste respecto al enrutado actual.", "The imported document does not change any setting versus the current routing.");
    host.append(same);
    return;
  }
  var list = document.createElement("ul");
  preview.changes.forEach(function (change) {
    var item = document.createElement("li");
    item.textContent = change.path + ": " +
      JSON.stringify(change.before === undefined ? null : change.before) + " → " +
      JSON.stringify(change.after === undefined ? null : change.after);
    list.append(item);
  });
  host.append(list);
}

async function doRoutingImportPreview() {
  var text = document.getElementById("routingImportText");
  var raw = text ? text.value : "";
  if (!raw.trim()) {
    setRoutingImportApplyEnabled(false);
    renderRoutingImportDiff(null);
    setRoutingImportStatus(L("Pega o carga un routing.json antes de previsualizar.", "Paste or load a routing.json before previewing."), "err");
    return;
  }
  setRoutingImportStatus(L("Validando y calculando la vista previa…", "Validating and computing the preview…"), "");
  try {
    var payload = await post("/routing/import", { routingText: raw, dryRun: true });
    routingImportRevision = typeof payload.revision === "string" ? payload.revision : "";
    renderRoutingImportDiff(payload.preview);
    setRoutingImportApplyEnabled(true);
    var count = payload.preview ? payload.preview.changeCount : 0;
    setRoutingImportStatus(
      L("Vista previa válida: ", "Valid preview: ") + count +
      L(count === 1 ? " cambio detectado. Nada se ha guardado." : " cambios detectados. Nothing has been saved.", " changes detected. Nothing has been saved."),
      "ok"
    );
  } catch (error) {
    setRoutingImportApplyEnabled(false);
    renderRoutingImportDiff(null);
    setRoutingImportStatus(L("Vista previa fallida: ", "Preview failed: ") + friendlyError(error), "err");
  }
}

async function doRoutingImportApply() {
  var text = document.getElementById("routingImportText");
  var raw = text ? text.value : "";
  var confirmed = window.confirm(L("¿Reemplazar el enrutado actual con el routing.json importado? Esta acción se puede deshacer con «Deshacer».", "Replace the current routing with the imported routing.json? This can be undone with «Undo»."));
  if (!confirmed) return;
  setRoutingImportApplyEnabled(false);
  setRoutingImportStatus(L("Aplicando la importación…", "Applying the import…"), "");
  try {
    var body = { routingText: raw, dryRun: false, confirm: true };
    if (routingImportRevision) body.baseRevision = routingImportRevision;
    await post("/routing/import", body);
    setRoutingImportStatus(L("Importación aplicada. El enrutado se ha reemplazado.", "Import applied. The routing was replaced."), "ok");
    renderRoutingImportDiff(null);
    await refreshData();
  } catch (error) {
    if (error.status === 412) {
      setRoutingImportStatus(L("Otra escritura cambió el enrutado antes que tú; vuelve a previsualizar.", "Another write changed the routing before you; preview again."), "err");
    } else {
      setRoutingImportStatus(L("No se pudo aplicar la importación: ", "Could not apply the import: ") + friendlyError(error), "err");
    }
    renderRoutingImportDiff(null);
  }
}

function wireRoutingImport() {
  var preview = document.getElementById("routingImportPreview");
  if (preview && !preview.dataset.wired) {
    preview.dataset.wired = "1";
    preview.addEventListener("click", function () { doRoutingImportPreview(); });
  }
  var apply = document.getElementById("routingImportApply");
  if (apply && !apply.dataset.wired) {
    apply.dataset.wired = "1";
    apply.addEventListener("click", function () { doRoutingImportApply(); });
  }
  var file = document.getElementById("routingImportFile");
  if (file && !file.dataset.wired) {
    file.dataset.wired = "1";
    file.addEventListener("click", function () {
      var input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,application/json";
      input.onchange = function () {
        var picked = input.files && input.files[0];
        if (!picked) return;
        picked.text().then(function (raw) {
          var box = document.getElementById("routingImportText");
          if (box) box.value = raw;
          setRoutingImportApplyEnabled(false);
          renderRoutingImportDiff(null);
          setRoutingImportStatus(L("Fichero cargado; pulsa «Vista previa» para validarlo.", "File loaded; press «Preview» to validate it."), "");
        }).catch(function () {
          setRoutingImportStatus(L("No se pudo leer el fichero.", "Could not read the file."), "err");
        });
      };
      input.click();
    });
  }
  var box = document.getElementById("routingImportText");
  if (box && !box.dataset.wired) {
    box.dataset.wired = "1";
    // Editing the text invalidates the previous preview (stale diff).
    box.addEventListener("input", function () {
      setRoutingImportApplyEnabled(false);
    });
  }
}

// Issue #916: self-wire inside this chunk — the renderer-flows harness mounts
// CLIENT_CORE + CLIENT_ACTIONS without CLIENT_ROUTING, so the wiring call must
// not live in client-actions (where wireRoutersTab has a noop stub).
wireRoutingImport();
`;

// Client section "catalog tab" (split from renderer.mjs, issue #13).
export const CLIENT_CATALOG = String.raw`// --- catalog tab ------------------------------------------------------------

function renderCatalog() {
  renderCatalogDiagnostics();
  var table = clear("catalogTable");
  var head = el("thead");
  head.append(el("tr", null, [
    // Issue #917 (a11y): scope="col" ancla cada cabecera a su columna para
    // lectores de pantalla (WCAG 1.3.1); sin él la fila de th es anónima.
    el("th", { textContent: L("Modelo", "Model"), attrs: { scope: "col" } }),
    el("th", { textContent: L("ID exacto de runtime", "Exact runtime ID"), attrs: { scope: "col" } }),
    el("th", { textContent: L("Proveedor / ID runtime", "Provider / runtime ID"), attrs: { scope: "col" } }),
    el("th", { textContent: L("Fabricante", "Vendor"), attrs: { scope: "col" } }),
    el("th", { textContent: L("Origen del dato", "Data origin"), className: "tiny", attrs: { scope: "col" } }),
    el("th", { textContent: L("Precio", "Price"), attrs: { scope: "col" } }),
    el("th", { textContent: L("Contexto", "Context"), attrs: { scope: "col" } }),
    el("th", { textContent: L("Global", "Global"), className: "num", attrs: { scope: "col" } })
  ]));
  table.append(head);

  var body = el("tbody");
  var searchQuery = filters.search || "";
  catalog.forEach(function (group) {
    var filteredModels = catalogFilter(group.models, searchQuery);
    if (filteredModels.length === 0) return; // skip groups with no matches
    body.append(el("tr", null, [
      el("td", { colSpan: 8, className: "small muted", textContent: group.label + " (" + group.id + ") — " + filteredModels.length + L(" modelos", " models") })
    ]));
    filteredModels.forEach(function (model) {
      var origin = model.vendorSource === "runtime" ? "runtime"
        : model.vendorSource === "snapshot" ? (model.curated ? L("snapshot (curado)", "snapshot (curated)") : "snapshot")
        : model.vendorSource === "family" ? L("inferido por familia", "inferred from family")
        : model.vendorSource === "heuristic" ? L("inferido por nombre", "inferred from name")
        : L("desconocido", "unknown");
      body.append(el("tr", null, [
        el("td", { className: "small", textContent: model.label }),
        el("td", { className: "tiny mono", textContent: model.id }),
        el("td", { className: "small mono", textContent: group.label + " / " + group.id }),
        el("td", { className: "small" }, [
          el("span", { className: "dot", style: { background: vendorColor(vendorOf(model)) } }),
          el("span", { textContent: " " + vendorOf(model) })
        ]),
        el("td", { className: "tiny muted", textContent: origin }),
        el("td", null, [tierChip(model.tier)]),
        el("td", { className: "small", textContent: contextLabel(model.context) }),
        el("td", { className: "num small", textContent: model.bench && typeof model.bench.total === "number" ? num(model.bench.total) : "—" })
      ]));
    });
  });
  if (!allModels().length) {
    // Riley flag: an empty catalog table with no explanation reads as broken.
    body.append(el("tr", { className: "empty-row" }, [
      el("td", { colSpan: 8, textContent: L("El catálogo está vacío: el runtime no reportó modelos y no hay catálogo de respaldo. Pulsa «Actualizar modelos» para volver a pedir la lista.", "The catalog is empty: the runtime reported no models and there is no backup catalog. Press «Update models» to request the list again.") })
    ]));
  }
  table.append(body);

  var external = allModels().filter(function (model) { return model.external; }).length;
  var sourceIsLive = catalogSnapshot.source === "live";
  document.getElementById("catalogSub").textContent = sourceIsLive
    ? allModels().length + L(" modelos en ", " models across ") + catalog.length + L(" proveedores (", " providers (") + external +
      L(" IDs cualificados por proveedor) reportados por el runtime de esta sesión. Que aparezcan aquí no verifica credenciales ni inferencia.", " provider-qualified IDs) reported by this session's runtime. Their presence here does not verify credentials or inference.")
    : L("No hay lista de modelos en vivo; se muestra el catálogo de respaldo, que no puede confirmar disponibilidad.", "There is no live model list; the backup catalog is shown, which cannot confirm availability.");

  var withVendor = allModels().filter(function (model) { return model.vendor; }).length;
  document.getElementById("catalogMeta").textContent =
    L("Dato de fabricante identificado para ", "Vendor identified for ") + withVendor + L(" de ", " of ") + allModels().length + L(" modelos. ", " models. ") +
    L("Proviene del runtime o de la instantánea pública; no implica registro en proveedor ni que la llamada vaya a funcionar.", "It comes from the runtime or the public snapshot; it does not imply provider registration or that the call will work.");
}

function renderCatalogDiagnostics() {
  var host = clear("catalogDiagnostics");
  var live = catalogSnapshot.source === "live";
  var knownIds = new Set(allModels().map(function (model) { return model.id; }));
  var rows = [[L("Etapa / subagente", "Stage / subagent"), L("ID de modelo configurado", "Configured model ID"), L("Exigencia", "Requirement"), L("Estado en el runtime", "Runtime status")]];
  var statusFor = function (model) {
    return !live ? L("Desconocido — catálogo de respaldo", "Unknown — backup catalog")
      : knownIds.has(model) ? L("Listado por el runtime en vivo", "Listed by the live runtime")
      : L("No lo expone esta sesión", "Not exposed by this session");
  };
  ["orchestrate", "plan", "execute", "verify"].forEach(function (role) {
    var model = state.roles && state.roles[role] && state.roles[role].model || "";
    rows.push([role, model || L("(sin configurar)", "(not configured)"), "—", statusFor(model)]);
  });
  // A subagent pin is the one enforced with modelPolicy=required, so an id the
  // runtime cannot resolve silently routes elsewhere; the rows make that visible.
  var pinnedAgents = (state.subagents && state.subagents.agents) || {};
  Object.keys(pinnedAgents).forEach(function (type) {
    var entry = pinnedAgents[type] || {};
    if (!entry.model) return;
    rows.push(["subagent:" + type, entry.model, entry.modelPolicy || L("(predeterminada)", "(default)"), statusFor(entry.model)]);
  });
  var sourceText = live
    ? L("Fuente: session.rpc.model.list() — runtime de la sesión en vivo", "Source: session.rpc.model.list() — this session's live runtime")
    : L("Fuente: catálogo de respaldo — no se pudo confirmar disponibilidad en vivo", "Source: backup catalog — live availability could not be confirmed");
  var checkedText = catalogDiagnostics.fetchedAt
    ? L("Última comprobación: ", "Last checked: ") + new Date(catalogDiagnostics.fetchedAt).toLocaleString()
    : L("Última comprobación: desconocida", "Last checked: unknown");
  host.append(el("p", { className: "note", textContent: sourceText + ". " + checkedText +
    ". " + (catalogDiagnostics.modelCount ?? allModels().length) + L(" modelos en ", " models across ") +
    (catalogDiagnostics.providers || []).length + L(" proveedores.", " providers.") }));
  // Issue #120: degraded post-persist failures (settings/broadcast) surface here
  // so the canvas shows the partial success, not just a silent "saved".
  var degradedRows = Array.isArray(catalogDiagnostics.degraded) ? catalogDiagnostics.degraded : [];
  if (degradedRows.length) {
    var latest = degradedRows[degradedRows.length - 1];
    var degradedLabel = latest.step === "broadcastRouting"
      ? L("Difusión a las ventanas", "Broadcast to windows")
      : L("Aplicación a la sesión", "Apply to session");
    host.append(el("p", { className: "note", textContent:
      L("Fallo degradado tras guardar: ", "Degraded post-save failure: ") + degradedLabel +
      " (" + latest.endpoint + ", " + new Date(latest.at).toLocaleString() + "). " +
      L("El cambio quedó guardado en disco, pero ese paso no se completó; reintenta la acción o revisa el registro de la extensión. Hay ", "The change was saved to disk, but that step did not complete; retry the action or check the extension log. There are ") +
      degradedRows.length + L(" eventos registrados.", " recorded events.") }));
  }
  // Issue #643: provider kill-switch indicator. Providers excluded by
  // MODEL_ROUTER_DISABLED_PROVIDERS are simply absent from the table above;
  // this note tells the user why they vanished and that removing the env var
  // reactivates them immediately.
  var disabledProviders = Array.isArray(catalogDiagnostics.disabledProviders) ? catalogDiagnostics.disabledProviders : [];
  if (disabledProviders.length) {
    host.append(el("p", { className: "note", textContent:
      L("Proveedor(es) desactivado(s) por kill-switch: ", "Provider(s) disabled by kill-switch: ") +
      disabledProviders.join(", ") +
      L(". No aparecen en el catálogo ni en las sugerencias de pin. Quita el id de MODEL_ROUTER_DISABLED_PROVIDERS para reactivarlo. ", "They are excluded from the catalog and pin suggestions. Remove the id from MODEL_ROUTER_DISABLED_PROVIDERS to reactivate it. ") }));
  }
  if (!live) {
    host.append(el("p", { className: "note", textContent:
      catalogSnapshot.diagnostic || L("La petición de modelos en vivo falló o no devolvió modelos; consulta el registro de la extensión para más detalle. El catálogo de respaldo es solo informativo y no puede confirmar disponibilidad.", "The live model request failed or returned no models; check the extension log for more detail. The backup catalog is informational only and cannot confirm availability.") }));
  }
  host.append(el("p", { className: "note", textContent:
    L("«Listado por el runtime en vivo» significa que la sesión actual reporta ese ID exacto; no verifica credenciales del proveedor ni una petición de inferencia con éxito. «No lo expone esta sesión» no significa que el modelo falte en los ajustes de la app ni en el registro de un proveedor.", "«Listed by the live runtime» means the current session reports that exact ID; it does not verify provider credentials or a successful inference request. «Not exposed by this session» does not mean the model is missing from the app's settings or from a provider's registry.") }));
  var table = el("table");
  var head = el("thead");
  head.append(el("tr", null, rows[0].map(function (text) { return el("th", { textContent: text, attrs: { scope: "col" } }); })));
  table.append(head);
  var body = el("tbody");
  rows.slice(1).forEach(function (row) {
    body.append(el("tr", null, row.map(function (cell, index) {
      return el("td", {
        className: index === 1 ? "tiny mono" : index === 0 ? "mono" : "small",
        textContent: cell
      });
    })));
  });
  table.append(body);
  host.append(el("div", { className: "tablewrap" }, table));
}

  /**
   * Renders a provider-label editor. The user types a provider ID and a display name,
   * clicks "Add", then clicks "Guardar y aplicar" to persist the change.
   */
  function renderProviderLabelsEditor() {
    var host = clear("providerLabelsEditor");
    if (!host) return;

    var existing = state.routing && state.routing.providerLabels ? state.routing.providerLabels : {};
    var externalProviders = [];
    catalog.forEach(function (group) {
      if (group.id !== "copilot") {
        externalProviders.push({ id: group.id, label: group.label });
      }
    });

    // If no external providers from catalog, try to list known ones from routing
    if (!externalProviders.length) {
      Object.keys(existing).forEach(function (pid) {
        if (pid !== "copilot") {
          externalProviders.push({ id: pid, label: existing[pid] });
        }
      });
    }

    // Input row
    var inputRow = el("div", { className: "filters-row", style: { marginBottom: "10px" } });
    var idInput = el("input", {
      type: "text",
      placeholder: L("ID del proveedor (ej. c086cdfb-... o el hostname)", "Provider ID (e.g. c086cdfb-... or the hostname)"),
      // Issue #917 (a11y): el placeholder no es nombre accesible; aria-label
      // describe el campo para lectores de pantalla (WCAG 1.3.1 / 4.1.2).
      attrs: { "aria-label": L("ID del proveedor", "Provider ID") },
      style: { flex: "1 1 280px", fontSize: "12px", padding: "4px 8px", border: "1px solid var(--border-color-default, #d1d9e0)", borderRadius: "6px" }
    });
    var labelInput = el("input", {
      type: "text",
      placeholder: L("Nombre legible (ej. Mi proveedor externo)", "Readable name (e.g. My external provider)"),
      attrs: { "aria-label": L("Nombre legible del proveedor", "Provider readable name") },
      style: { flex: "1 1 200px", fontSize: "12px", padding: "4px 8px", border: "1px solid var(--border-color-default, #d1d9e0)", borderRadius: "6px" }
    });
    var addBtn = el("button", {
      className: "toggle",
      type: "button",
      textContent: L("Agregar", "Add"),
      style: { fontSize: "11px", padding: "3px 12px" },
      onclick: function () {
        var pid = idInput.value.trim();
        var plabel = labelInput.value.trim();
        if (!pid || !plabel) {
          // Riley flag: silently ignoring empty input left the user guessing.
          msg.textContent = L("Escribe el ID del proveedor y el nombre legible antes de agregar.", "Type both the provider ID and the readable name before adding.");
          (pid ? labelInput : idInput).focus();
          return;
        }
        existing[pid] = plabel;
        msg.textContent = "";
        renderProviderLabelsEditor();
      }
    });
    var msg = el("div", {
      className: "tiny",
      style: { marginTop: "6px", color: "var(--color-danger-fg, #cf222e)", display: "none" }
    });
    inputRow.append(idInput, labelInput, addBtn);
    host.append(inputRow, msg);
    // Keep msg visible whenever it carries text.
    var syncMsg = function () { msg.style.display = msg.textContent ? "" : "none"; };
    var originalAddClick = addBtn.onclick;
    addBtn.onclick = function () { originalAddClick(); syncMsg(); };

    // List of existing labels
    if (externalProviders.length || Object.keys(existing).length) {
      var listDiv = el("div", { style: { marginTop: "8px" } });
      var entries = externalProviders.length ? externalProviders : [];
      Object.keys(existing).forEach(function (pid) {
        if (!entries.find(function (e) { return e.id === pid; })) {
          entries.push({ id: pid, label: existing[pid] });
        }
      });
      entries.forEach(function (entry) {
        var row = el("div", { className: "filters-row", style: { marginBottom: "4px", alignItems: "center" } });
        var idSpan = el("span", {
          className: "tiny mono",
          textContent: entry.id,
          style: { minWidth: "120px", color: "var(--text-color-muted, #59636e)" }
        });
        var labelSpan = el("span", {
          textContent: entry.label,
          style: { flex: "1 1 auto" }
        });
        // BYOK fallback labels ("BYOK · …" o el prefijo legacy) signals an
        // opaque provider id; offer to rename it instead of leaving the
        // truncated id as the group's only readable name.
        var isFallback = typeof entry.label === "string" &&
          (entry.label.indexOf("BYOK ·") === 0 || entry.label.indexOf("Proveedor externo") === 0);
        if (isFallback) {
          labelSpan.append(el("span", {
            className: "tiny",
            textContent: L("  ← id opaco, asígnale un nombre legible", "  ← opaque id, give it a readable name"),
            style: { color: "var(--text-color-muted, #59636e)", marginLeft: "6px" }
          }));
          var renameBtn = el("button", {
            className: "toggle",
            type: "button",
            textContent: "✎",
            title: L("Editar el nombre de este proveedor", "Edit this provider's name"),
            // Issue #917 (a11y): botón de icono solo con title; aria-label da
            // nombre accesible estable (WCAG 4.1.2).
            attrs: { "aria-label": L("Editar el nombre de este proveedor", "Edit this provider's name") },
            style: { fontSize: "10px", padding: "2px 8px", opacity: ".7" },
            onclick: function () {
              idInput.value = entry.id;
              labelInput.value = "";
              labelInput.focus();
              msg.textContent = "";
            }
          });
          row.append(renameBtn);
        }
        var removeBtn = el("button", {
          className: "toggle",
          type: "button",
          textContent: "✕",
          // Issue #917 (a11y): el botón ✕ no tenía nombre accesible; ahora
          // incluye el id del proveedor que se quita (WCAG 4.1.2).
          title: L("Quitar ", "Remove ") + entry.id,
          attrs: { "aria-label": L("Quitar ", "Remove ") + entry.id },
          style: { fontSize: "10px", padding: "2px 8px", opacity: ".6" },
          onclick: function () {
            delete existing[entry.id];
            renderProviderLabelsEditor();
          }
        });
        row.append(idSpan, labelSpan, removeBtn);
        listDiv.append(row);
      });
      host.append(listDiv);
    }
  }

  function renderCatalogDefs() {
  defs("catalogDefs", [
    [L("Estado en el runtime", "Runtime status"), L("Solo se marca como listado un ID de modelo exacto presente en una lista de modelos en vivo de la sesión con éxito. No es una prueba de credenciales, endpoint ni inferencia.", "Only an exact model ID present in a successful live model list for the session is marked as listed. It is not proof of credentials, endpoint, or inference.")],
    [L("Catálogo de respaldo", "Backup catalog"), L("Lista solo informativa que se usa cuando la lista de modelos de la sesión no está disponible. Nunca confirma que un modelo del flujo de trabajo esté disponible.", "An informational-only list used when the session's model list is unavailable. It never confirms that a workflow model is available.")],
    [L("Proveedor", "Provider"), L("Quién sirve el modelo. GitHub Copilot, o el proveedor externo cuya clave tengas configurada.", "Who serves the model. GitHub Copilot, or the external provider whose key you have configured.")],
    [L("Fabricante", "Vendor"), L("Quién lo construyó. Se muestra aparte del proveedor porque un mismo fabricante puede llegar por varias vías.", "Who built it. It is shown separately from the provider because the same vendor can arrive through several channels.")],
    [L("Origen del dato", "Data origin"), L("De dónde ha salido el fabricante: del runtime, de la instantánea pública, de la familia del modelo o de una heurística sobre el identificador.", "Where the vendor came from: the runtime, the public snapshot, the model family, or a heuristic over the identifier.")],
    [L("Precio", "Price"), L("Categoría de precio del plan en los modelos de Copilot; en los de clave propia, el precio de API que publica el fabricante.", "Plan price category for Copilot models; for own-key models, the API price the vendor publishes.")],
    [L("Contexto", "Context"), L("Cuántos tokens caben en una sola conversación. Más contexto permite analizar proyectos enteros, y también encarece cada llamada.", "How many tokens fit in a single conversation. More context lets you analyze whole projects, and also raises the cost of each call.")],
    [L("Global", "Global"), L("Nota media de los benchmarks públicos. Un guion significa que ese modelo todavía no aparece en ninguno.", "Average score across public benchmarks. A dash means that model does not yet appear in any.")]
  ]);
}
`;

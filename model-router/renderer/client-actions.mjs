// Client section "actions" (split from renderer.mjs, issue #13).
//
// Issue #336: the modal units live in ./client-modal.mjs and the SSE live-update
// unit in ./client-sse.mjs. They are concatenated back here in their original
// positions so the assembled canvas script stays byte-identical (the golden pins
// test/__golden__/renderer.html and test/__golden__/client-actions.js are proof).
import { CLIENT_MODAL } from "./client-modal.mjs";
import { CLIENT_SSE } from "./client-sse.mjs";

export const CLIENT_ACTIONS = [
  String.raw`// --- actions ----------------------------------------------------------------

async function post(path, body) {
  var response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Router-Token": ROUTER_TOKEN },
    body: JSON.stringify(body || {})
  });
  if (!response.ok) {
    var error = new Error("HTTP " + response.status);
    error.status = response.status;
    try {
      var payload = await response.json();
      if (payload && typeof payload.error === "string") { error.serverError = payload.error; error.payload = payload; }
    } catch (_) { /* sin cuerpo JSON: el status es toda la información */ }
    throw error;
  }
  return response.json();
}

/**
 * Convierte un error técnico en un mensaje humano con pista de recuperación.
 * (impeccable P2-4: "Failed to fetch" / "HTTP 500" se mostraban crudos, sin guía.)
 */
function friendlyError(error) {
  var detail = error && error.serverError ? String(error.serverError) : "";
  var message = String((error && error.message) || "");
  var status = error && error.status;
  if (!status && /failed to fetch|networkerror|load failed/i.test(message)) {
    return detail
      ? L("No se pudo conectar con el servidor local: ", "Could not connect to the local server: ") + detail + " " +
        L("Reabre el panel (ciérralo y vuelve a abrirlo) para restablecer la conexión.", "Reopen the panel (close it and open it again) to restore the connection.")
      : L("No se pudo conectar con el servidor local. Suele pasar tras reiniciar la app o recargar la extensión: reabre el panel y vuelve a intentarlo.",
          "Could not connect to the local server. This usually happens after restarting the app or reloading the extension: reopen the panel and try again.");
  }
  if (status === 401 || status === 403) {
    return L("El servidor rechazó la petición (HTTP " + status + ", token caducado o no válido). ",
             "The server rejected the request (HTTP " + status + ", expired or invalid token). ") +
           L("Reabre el panel para obtener un token nuevo y repite la acción.",
             "Reopen the panel to get a fresh token, then repeat the action.");
  }
  if (status >= 500) {
    return L("El servidor local devolvió un error interno (HTTP " + status + "). ",
             "The local server returned an internal error (HTTP " + status + "). ") +
           (detail ? L("Detalle: ", "Details: ") + detail + ". " : "") +
           L("Reintenta en un momento; si persiste, pulsa «Actualizar» para recargar los datos.",
             "Retry shortly; if it persists, press «Refresh» to reload the data.");
  }
  if (status) {
    return L("El servidor rechazó la petición (HTTP " + status + "). ", "The server rejected the request (HTTP " + status + "). ") +
           (detail ? L("Detalle: ", "Details: ") + detail + ". " : "") +
           L("Revisa lo cambiado e inténtalo de nuevo.", "Review the changes and try again.");
  }
  return L("Error inesperado: ", "Unexpected error: ") + (message || L("desconocido", "unknown"));
}

// --- revisión de cambios antes de guardar ------------------------------------

/** Nombre humano de un modelo: etiqueta del catálogo si existe, id si no. */
function modelLabel(id) {
  if (!id) return L("(sin definir)", "(unset)");
  var model = findModel(id);
  return model ? model.label : id;
}

function fallbackLabel(list) {
  var arr = Array.isArray(list) ? list : [];
  return arr.length ? arr.map(modelLabel).join(" → ") : L("(ninguno)", "(none)");
}

/**
 * Diferencia dos documentos de enrutado como filas "campo: antes → después",
 * agrupadas por sección y solo con los cambios reales.
 */
function diffRoutingRows(base, next) {
  base = base || {}; next = next || {};
  var groups = [];
  function group(key, title) {
    var g = groups.find(function (x) { return x.key === key; });
    if (!g) { g = { key: key, title: title, rows: [] }; groups.push(g); }
    return g;
  }
  function add(key, title, label, before, after) {
    if (before === after) return;
    group(key, title).rows.push({ label: label, before: before, after: after });
  }

  ["orchestrate", "plan", "execute", "verify"].forEach(function (role) {
    var b = (base.roles && base.roles[role]) || {};
    var n = (next.roles && next.roles[role]) || {};
    add("roles", L("Roles del workflow", "Workflow roles"), role + L(" · modelo", " · model"), modelLabel(b.model), modelLabel(n.model));
    add("roles", L("Roles del workflow", "Workflow roles"), role + L(" · esfuerzo", " · effort"), b.effort || L("(sin definir)", "(unset)"), n.effort || L("(sin definir)", "(unset)"));
    add("roles", L("Roles del workflow", "Workflow roles"), role + " · fallback", fallbackLabel(b.fallback), fallbackLabel(n.fallback));
  });

  var ba = (base.subagents && base.subagents.agents) || {};
  var na = (next.subagents && next.subagents.agents) || {};
  var types = subagentTypes.slice();
  Object.keys(na).forEach(function (t) { if (types.indexOf(t) < 0) types.push(t); });
  types.forEach(function (type) {
    var b = ba[type] || {};
    var n = na[type] || {};
    add("subagents", L("Subagentes", "Subagents"), type + L(" · modelo", " · model"), modelLabel(b.model), modelLabel(n.model));
    add("subagents", L("Subagentes", "Subagents"), type + L(" · esfuerzo", " · effort"), b.effortLevel || L("(sin definir)", "(unset)"), n.effortLevel || L("(sin definir)", "(unset)"));
    add("subagents", L("Subagentes", "Subagents"), type + L(" · exigencia", " · strictness"), b.modelPolicy || "inherit", n.modelPolicy || "inherit");
    add("subagents", L("Subagentes", "Subagents"), type + " · fallback", fallbackLabel(b.fallback), fallbackLabel(n.fallback));
  });

  var bc = base.subagents && base.subagents.maxConcurrency;
  var nc = next.subagents && next.subagents.maxConcurrency;
  add("subagents", L("Subagentes", "Subagents"), "maxConcurrency", bc === undefined ? L("(por defecto 4)", "(default 4)") : String(bc), nc === undefined ? L("(por defecto 4)", "(default 4)") : String(nc));

  var bl = base.providerLabels || {};
  var nl = next.providerLabels || {};
  var pids = Object.keys(nl).filter(function (k) { return Object.keys(bl).indexOf(k) < 0; });
  Object.keys(bl).forEach(function (k) { if (nl[k] !== bl[k]) pids.push(k); });
  pids.forEach(function (pid) {
    var b = bl[pid] === undefined || bl[pid] === null ? L("(auto)", "(auto)") : bl[pid];
    var n = nl[pid] === undefined || nl[pid] === null ? L("(auto)", "(auto)") : nl[pid];
    add("providers", L("Etiquetas de proveedor", "Provider labels"), providerLabel(pid), b, n);
  });

  return groups.filter(function (g) { return g.rows.length; });
}`,
  CLIENT_MODAL,
  String.raw`/** Recarga el documento guardado en el servidor como nueva base, sin tocar el disco. */
async function discardPending() {
  try {
    var payload = await (await fetch("/routing")).json();
    state = payload.routing;
    savedRouting = cloneConfig(state);
    routingRevision = payload.revision || "absent";
    dirty = false;
    setStatus(L("Cambios locales descartados; ahora trabajas sobre lo guardado.", "Local changes discarded; you are now working on the saved version."), "ok");
    renderAll();
  } catch (error) {
    setStatus(L("No se pudo recargar lo guardado: ", "Could not reload the saved data: ") + friendlyError(error), "err");
  }
}

/**
 * Issue #142: the degraded-200 warning (issue #120) reaches the canvas with a
 * stable code and a Spanish fallback. Translation lives here, on the client,
 * through the bilingual L(es, en) helper keyed on UI_LANG; the server never
 * builds an i18n layer. Unknown codes fall back to the raw server text, so a
 * version skew between server and canvas can never blank the warning out.
 */
function degradedWarningText(result) {
  if (result.warningCode === "applySubagentSettings") {
    return L("Guardado, pero no se pudo aplicar a la sesión activa. Reintenta la aplicación o revisa el registro de la extensión.", "Saved, but it couldn't be applied to the active session. Retry the apply or check the extension log.");
  }
  if (result.warningCode === "broadcastRouting") {
    return L("Guardado, pero no se pudo notificar a las ventanas abiertas. Reabre el canvas para ver el estado actualizado.", "Saved, but the open windows couldn't be notified. Reopen the canvas to see the updated state.");
  }
  return result.warning || "";
}

/**
 * Estado de la barra tras un guardado: mensaje + "Deshacer último cambio",
 * borrable con ✕.
 */
function setSavedStatus(text) {
  // Issue #142: reuse setStatus for the base clear + message + tone write, so
  // every save-status path shares one implementation. The undo/close affordance
  // is layered on top and the rendered bar is identical to the previous output.
  setStatus(text ? text + " " : "");
  var node = document.getElementById("status");
  var undo = el("button", {
    type: "button",
    className: "toggle",
    textContent: L("Deshacer último cambio", "Undo last change"),
    title: L("Restaura la configuración guardada antes de este cambio", "Restores the configuration saved before this change"),
    onclick: function () { doUndo(undo); }
  });
  node.append(undo);
  var close = el("button", {
    type: "button",
    className: "toggle",
    textContent: "✕",
    title: L("Ocultar", "Hide"),
    attrs: { "aria-label": L("Ocultar aviso de guardado", "Hide save notice") },
    onclick: function () {
      node.replaceChildren();
      dirty = false;
      setStatus(L("Hay cambios sin guardar.", "Unsaved changes."), "warn");
      if (!pendingChanges()) setStatus("", "");
    }
  });
  node.append(close);
  // setStatus wrote the text with no tone; the save bar is always "ok".
  node.dataset.tone = "ok";
}

function pendingChanges() {
  return diffRoutingRows(savedRouting, state).length > 0;
}

async function doUndo(button) {
  if (button) button.disabled = true;
  setStatus(L("Deshaciendo…", "Undoing…"));
  try {
    var result = await post("/undo", {});
    state = result.routing;
    savedRouting = cloneConfig(result.routing);
    routingRevision = result.revision || "absent";
    dirty = false;
    renderAll();
    if (result.warning) setStatus(degradedWarningText(result), "warn");
    else setStatus(L("Último cambio deshecho.", "Last change undone."), "ok");
  } catch (error) {
    setStatus(L("No se pudo deshacer: ", "Could not undo: ") + friendlyError(error), "err");
  }
}

async function doSave(force) {
  setStatus(L("Guardando…", "Saving…"));
  var body = cloneConfig(state);
  if (!force) body.baseRevision = routingRevision;
  try {
    var result = await post("/routing", body);
    state = result.routing;
    savedRouting = cloneConfig(result.routing);
    routingRevision = result.revision || "absent";
    dirty = false;
    renderAll();
    // Issue #120: a post-persist failure (settings/broadcast) comes back as a 200
    // carrying the new revision, so the client is no longer left stale; surface
    // the partial-success warning instead of claiming a clean apply.
    if (result.warning) setStatus(degradedWarningText(result), "warn");
    else setSavedStatus(result.applied ? L("Guardado y aplicado a la sesión.", "Saved and applied to the session.") : L("Guardado.", "Saved."));
  } catch (error) {
    if (error.status === 412 && error.payload && error.payload.routing) {
      // El servidor rechazó escribir: adopta la revisión en disco como base
      // para que «Descartar» y el próximo guardado comparen contra lo real.
      savedRouting = cloneConfig(error.payload.routing);
      routingRevision = error.payload.revision || "absent";
      openConflictModal();
      setStatus(L("Conflicto: otra ventana guardó antes.", "Conflict: another window saved first."), "err");
      return;
    }
    setStatus(L("No se pudo guardar: ", "Could not save: ") + friendlyError(error), "err");
  }
}

async function doReset() {
  setStatus(L("Calculando diferencias…", "Calculating differences…"));
  var defaults;
  try {
    defaults = (await (await fetch("/defaults")).json()).routing;
  } catch (error) {
    setStatus(L("No se pudieron leer los valores por defecto: ", "Could not read the default values: ") + friendlyError(error), "err");
    return;
  }
  var rows = diffRoutingRows(state, defaults);
  openReviewModal(rows, {
    title: L("Restaurar valores por defecto", "Restore default values"),
    warning: L("Esto reemplaza TODA la configuración por los valores por defecto del catálogo detectado. Podrás deshacerlo una vez.", "This replaces ALL configuration with the detected catalog's defaults. You can undo it once."),
    confirmText: L("Restaurar", "Restore"),
    onConfirm: function () {
      var body = {};
      body.baseRevision = routingRevision;
      setStatus(L("Restaurando…", "Restoring…"));
      post("/reset", body).then(function (result) {
        state = result.routing;
        savedRouting = cloneConfig(result.routing);
        routingRevision = result.revision || "absent";
        dirty = false;
        renderAll();
        if (result.warning) setStatus(degradedWarningText(result), "warn");
        else setSavedStatus(L("Valores por defecto restaurados.", "Default values restored."));
      }).catch(function (error) {
        if (error.status === 412 && error.payload && error.payload.routing) {
          savedRouting = cloneConfig(error.payload.routing);
          routingRevision = error.payload.revision || "absent";
          openConflictModal();
          setStatus(L("Conflicto: otra ventana guardó antes.", "Conflict: another window saved first."), "err");
          return;
        }
        setStatus(L("No se pudo restaurar: ", "Could not restore: ") + friendlyError(error), "err");
      });
    }
  });
}

function applyRouting() {
  var rows = diffRoutingRows(savedRouting, state);
  openReviewModal(rows, { title: L("Revisar cambios", "Review changes"), confirmText: L("Aplicar", "Apply"), onConfirm: function () { doSave(false); } });
}

function resetRouting() {
  doReset();
}

async function refreshData() {
  setStatus(L("Actualizando catálogo y datos públicos…", "Updating catalog and public data…"));
  try {
    var payload = await (await fetch("/catalog?refresh=1")).json();
    if (payload.catalog) {
      catalogSnapshot = payload.catalog;
      catalogDiagnostics = payload.diagnostics || {};
      catalog = catalogGroups(payload.catalog);
    }
    var data = await (await fetch("/data?refresh=1")).json();
    if (data.rows) benchRows = data.rows;
    if (data.meta) benchMeta = data.meta;
    if (data.source) benchSource = data.source;
    sceneSignature = null;
    if (three) disposeScene();
    setStatus(L("Datos actualizados.", "Data updated."), "ok");
    renderAll();
  } catch (error) {
    setStatus(L("No se pudo actualizar: ", "Could not update: ") + friendlyError(error), "err");
  }
}

async function refreshCatalog() {
  var status = document.getElementById("catalogRefreshStatus");
  status.textContent = L("Actualizando la lista de modelos de la sesión…", "Updating the session's model list…");
  status.dataset.tone = "";
  try {
    var response = await fetch("/catalog?refresh=1");
    if (!response.ok) throw new Error("HTTP " + response.status);
    var payload = await response.json();
    catalogSnapshot = payload.catalog || {};
    catalogDiagnostics = payload.diagnostics || {};
    catalog = catalogGroups(catalogSnapshot);
    status.textContent = catalogSnapshot.source === "live"
      ? L("Lista de modelos actualizada.", "Model list updated.")
      : L("Actualización terminada, pero solo hay disponible el catálogo de respaldo.", "Update finished, but only the fallback catalog is available.");
    status.dataset.tone = catalogSnapshot.source === "live" ? "ok" : "warn";
    renderAll();
  } catch (error) {
    status.textContent = L("No se pudo actualizar la lista de modelos: ", "Could not update the model list: ") + friendlyError(error);
    status.dataset.tone = "err";
  }
}

function renderAll() {
  invalidateMineKeys();
  renderRoles();
  renderSubagents();
  renderRoutingDefs();
  renderRouters();
  renderCatalog();
  renderCatalogDefs();
  renderProviderLabelsEditor();
  renderFilterBar();
  renderFilterBanner();
  renderRecommendations();
  renderProfile();
  renderScatter();
  renderBenchTable();
  renderBenchMeta();
  renderSceneLegend();
  renderGuide();
  renderSources();
}

function activateTab(name) {
  document.querySelectorAll("#tabs button").forEach(function (button) {
    var selected = button.dataset.tab === name;
    button.setAttribute("aria-selected", String(selected));
    button.setAttribute("tabindex", selected ? "0" : "-1");
  });
  document.querySelectorAll(".panel").forEach(function (panel) {
    panel.dataset.active = String(panel.dataset.panel === name);
  });
  if (name === "scene") ensureScene();
  if (name === "catalog") renderProviderLabelsEditor();
}

document.getElementById("tabs").addEventListener("click", function (event) {
  var button = event.target.closest("button[data-tab]");
  if (button) activateTab(button.dataset.tab);
});

// Issue #667: tablist keyboard navigation — begin #667 block
document.getElementById("tabs").addEventListener("keydown", function (event) {
  var key = event.key;
  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
  var buttons = document.querySelectorAll("#tabs button");
  if (!buttons.length) return;
  var current = -1;
  var i;
  for (i = 0; i < buttons.length; i++) {
    if (buttons[i] === document.activeElement) { current = i; break; }
  }
  if (current === -1) {
    for (i = 0; i < buttons.length; i++) {
      if (buttons[i].getAttribute("aria-selected") === "true") { current = i; break; }
    }
  }
  if (current === -1) current = 0;
  var next;
  if (key === "ArrowRight") next = (current + 1) % buttons.length;
  else if (key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
  else if (key === "Home") next = 0;
  else next = buttons.length - 1;
  event.preventDefault();
  activateTab(buttons[next].dataset.tab);
  buttons[next].focus();
});
// Issue #667: end #667 block
document.getElementById("apply").addEventListener("click", applyRouting);
document.getElementById("reset").addEventListener("click", resetRouting);
document.getElementById("refresh").addEventListener("click", refreshData);
document.getElementById("refreshCatalog").addEventListener("click", refreshCatalog);
document.getElementById("catalogSearch").addEventListener("input", function (event) {
  filters.search = event.target.value.trim();
  renderCatalog();
});
wireRoutersTab();

window.addEventListener("beforeunload", function (event) {
  if (!dirty) return;
  event.preventDefault();
  event.returnValue = "";
});

renderAll();`,
  CLIENT_SSE,
].join("\n\n");

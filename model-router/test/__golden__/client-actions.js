// --- actions ----------------------------------------------------------------

async function post(path, body) {
  // Issue #820: timeout+abort local; el código "client-timeout" lo curate friendlyError.
  var response = await fetchWithTimeout(path, {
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
      // Issue #666: código de error estable del servidor; lo usa errorCodeDetail
      // para traducir el mensaje en vez de mostrar el texto crudo del servidor.
      if (payload && typeof payload.code === "string") { error.code = payload.code; }
    } catch (_) { /* sin cuerpo JSON: el status es toda la información */ }
    throw error;
  }
  return response.json();
}

/**
 * Issue #666: mapa cerrado code→texto localizado del servidor. Se evalúa con
 * L() en el momento del render (nunca en carga) para respetar el cambio de
 * idioma. Un código desconocido devuelve "" y friendlyError cae al texto crudo
 * del servidor, de modo que un descuadre de versiones nunca deja errores en
 * blanco.
 */
function errorCodeDetail(code) {
  switch (code) {
    case "body-too-large": return L("El cuerpo de la petición supera el tamaño máximo permitido.", "The request body exceeds the maximum allowed size.");
    case "invalid-json-body": return L("El cuerpo de la petición no es JSON válido.", "The request body is not valid JSON.");
    case "request-timeout": return L("La solicitud tardó demasiado; inténtalo de nuevo.", "The request timed out; please try again.");
    case "invalid-router-doc": return L("El router no pasó la validación; revisa su formato.", "The router failed validation; check its format.");
    case "router-no-valid-routes": return L("El router no tiene rutas válidas que aplicar.", "The router has no valid routes to apply.");
    case "revision-conflict": return L("Otra escritura guardó cambios antes que tú; recarga y reintenta.", "Another write saved changes before you; reload and retry.");
    case "invalid-router-name": return L("Nombre de router inválido.", "Invalid router name.");
    case "router-not-found": return L("Ese router no existe.", "That router does not exist.");
    case "no-routers-to-apply": return L("No hay routers que aplicar.", "There are no routers to apply.");
    // Issue #896: playground dry-run — validación curada del prompt y del router elegido.
    case "playground-empty-prompt": return L("Escribe un prompt para simular la decisión de enrutado.", "Type a prompt to simulate the routing decision.");
    case "playground-prompt-unsafe": return L("El prompt incluye contenido inseguro para prompts (caracteres de control o delimitadores de política); retíralo antes de simular.", "The prompt includes prompt-unsafe content (control characters or policy delimiters); remove it before simulating.");
    case "playground-router-ambiguous": return L("Hay varios routers guardados; indica cuál simular con ?router=<nombre>.", "Several routers are saved; indicate which one to simulate with ?router=<name>.");
    case "playground-no-routers": return L("No hay ningún router activo ni guardado que simular.", "There is no active or saved router to simulate with.");
    case "playground-simulation-failed": return L("La simulación del playground no pudo completarse.", "The playground simulation could not complete.");
    case "pins-unconfirmed": return L("Hay pins de modelo no confirmados por el catálogo actual.", "Some model pins are not confirmed by the current catalog.");
    case "routing-locked": return L("Otra escritura del enrutado está en curso; espera un momento.", "Another routing write is in progress; wait a moment.");
    case "no-undo-snapshot": return L("No hay una versión anterior de los routers que deshacer.", "There is no earlier routers version to undo.");
    case "undo-noop": return L("No hay cambios que deshacer.", "There are no changes to undo.");
    case "no-undo-backup": return L("No hay una versión anterior que deshacer.", "There is no earlier version to undo.");
    case "undo-backup-corrupt": return L("La copia de seguridad está dañada; no se puede deshacer.", "The backup copy is corrupted; cannot undo.");
    case "undo-snapshot-corrupt": return L("La instantánea de deshacer está dañada y no se puede restaurar.", "The undo snapshot is corrupted and cannot be restored.");
    case "invalid-profile": return L("El perfil importado no es válido.", "The imported profile is invalid.");
    case "profile-bad-format": return L("El perfil no tiene el formato esperado.", "The profile does not have the expected format.");
    case "profile-bad-version": return L("La versión del perfil no es compatible.", "The profile version is not compatible.");
    case "profile-missing-routing": return L("El perfil no incluye un objeto routing válido.", "The profile does not include a valid routing object.");
    case "profile-missing-routers": return L("El perfil debe incluir un array routers.", "The profile must include a routers array.");
    case "profile-router-invalid": return L("El documento del router no pasó la validación de integridad; import cancelado.", "The router document failed integrity validation; import cancelled.");
    case "profile-prompt-unsafe": return L("El texto libre del perfil incluye contenido inseguro para prompts; corrígelo antes de importar.", "The profile's free text includes prompt-unsafe content; fix it before importing.");
    case "router-profile-invalid": return L("El perfil de router importado debe ser un objeto JSON.", "The imported router profile must be a JSON object.");
    case "router-profile-bad-format": return L("El perfil de router no tiene el formato esperado.", "The router profile does not have the expected format.");
    case "router-profile-bad-version": return L("La versión del perfil de router no es compatible.", "The router profile version is not compatible.");
    case "router-profile-missing-router": return L("El perfil de router no incluye un router válido.", "The router profile does not include a valid router.");
    case "router-profile-unknown-fields": return L("El perfil de router incluye campos desconocidos; import cancelado.", "The router profile includes unknown fields; import cancelled.");
    // Issue #750: bulk export/import — códigos estables para el perfil de varios routers.
    case "bulk-router-profile-invalid": return L("El perfil bulk de routers importado debe ser un objeto JSON.", "The imported bulk routers profile must be a JSON object.");
    case "bulk-router-profile-bad-format": return L("El perfil bulk de routers no tiene el formato esperado.", "The bulk routers profile does not have the expected format.");
    case "bulk-router-profile-bad-version": return L("La versión del perfil bulk de routers no es compatible.", "The bulk routers profile version is not compatible.");
    case "bulk-router-profile-unknown-fields": return L("El perfil bulk de routers incluye campos desconocidos; import cancelado.", "The bulk routers profile includes unknown fields; import cancelled.");
    case "bulk-router-profile-missing-routers": return L("El perfil bulk no incluye ningún router.", "The bulk profile does not include any router.");
    case "bulk-router-profile-invalid-items": return L("Algunos routers del perfil bulk no pasaron la validación; import cancelado.", "Some routers in the bulk profile failed validation; import cancelled.");
    // Issue #760: fallo de escritura en el bulk import — el servidor restaura el estado previo.
    case "bulk-router-profile-write-failed": return L("La importación en lote falló al escribir uno de los routers; se restauró el estado anterior de los routers.", "The bulk import failed while writing one of the routers; the previous routers state was restored.");
    // Issue #764: límites DoS del import bulk — rechazo curado antes de validar/escribir.
    case "bulk-router-profile-too-many-items": return L("El perfil bulk supera el máximo de routers permitidos; la importación quedó cancelada.", "The bulk profile exceeds the maximum number of routers allowed; the import was cancelled.");
    case "bulk-router-profile-payload-too-large": return L("El perfil bulk supera el tamaño máximo permitido; la importación quedó cancelada.", "The bulk profile exceeds the maximum allowed size; the import was cancelled.");
    // Issue #891: export JSON del failover trail — límite inválido y payload sobredimensionado.
    case "failover-export-bad-limit": return L("El parámetro limit del export del failover debe ser un entero positivo.", "The failover export limit parameter must be a positive integer.");
    case "failover-export-too-large": return L("El export del failover trail supera el tamaño máximo permitido.", "The failover trail export exceeds the maximum allowed size.");
    // Issue #915: panel «Historial» — límite de listado inválido.
    case "routers-history-bad-limit": return L("El parámetro limit del historial debe ser un entero positivo.", "The history limit parameter must be a positive integer.");
    // Issue #916: import de routing.json — validación curada antes de previsualizar/aplicar.
    case "routing-import-too-large": return L("El routing.json supera el tamaño máximo permitido; la importación quedó cancelada.", "The routing.json exceeds the maximum allowed size; the import was cancelled.");
    case "routing-import-bad-json": return L("El routing.json no es JSON válido.", "The routing.json is not valid JSON.");
    case "routing-import-invalid": return L("El routing.json no pasó la validación de esquema o contenido; revisa el documento.", "The routing.json failed schema or content validation; review the document.");
    case "routing-import-unknown-fields": return L("El routing.json incluye campos desconocidos; la importación quedó cancelada.", "The routing.json includes unknown fields; the import was cancelled.");
    case "internal-error": return L("Error interno del servidor; revisa el registro de la extensión.", "Internal server error; check the extension log.");
    // Issue #745: transporte/enrutado — cada respuesta de error del servidor
    // lleva un código estable que el canvas traduce.
    case "unexpected-host": return L("Host inesperado; la petición fue rechazada.", "Unexpected host; the request was rejected.");
    case "invalid-router-token": return L("Falta o no es válido el token del router.", "Missing or invalid router token.");
    case "not-found": return L("Recurso no encontrado.", "Not found.");
    case "vendor-not-bundled": return L("Ese archivo no está incluido en el paquete.", "That file is not bundled.");
    default: return "";
  }
}

/**
 * Convierte un error técnico en un mensaje humano con pista de recuperación.
 * (impeccable P2-4: "Failed to fetch" / "HTTP 500" se mostraban crudos, sin guía.)
 */
function friendlyError(error) {
  // Issue #820: el timeout local (AbortController) no es un error del servidor:
  // mensaje curado propio, no el genérico de «Error inesperado».
  if (error && error.code === "client-timeout") {
    return L("La petición tardó más de 15 segundos y se canceló. ",
             "The request took more than 15 seconds and was cancelled. ") +
           L("Comprueba que el servidor local responda e inténtalo de nuevo.",
             "Check that the local server is responding and try again.");
  }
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
    // Issue #688: un código conocido (p.ej. "internal-error") aporta su texto
    // localizado en vez del detalle crudo del servidor, que puede estar en
    // otro idioma; uno desconocido conserva el detalle como antes.
    var internalCodeText = errorCodeDetail(error && error.code);
    return L("El servidor local devolvió un error interno (HTTP " + status + "). ",
             "The local server returned an internal error (HTTP " + status + "). ") +
           (internalCodeText
             ? internalCodeText + " "
             : detail ? L("Detalle: ", "Details: ") + detail + ". " : "") +
           L("Reintenta en un momento; si persiste, pulsa «Actualizar» para recargar los datos.",
             "Retry shortly; if it persists, press «Refresh» to reload the data.");
  }
  if (status) {
    // Issue #666: un código conocido aporta su texto localizado; uno desconocido
    // (o ausente) cae al detalle crudo del servidor como antes.
    var codeText = errorCodeDetail(error && error.code);
    var body = codeText
      ? codeText + " "
      : detail ? L("Detalle: ", "Details: ") + detail + ". " : "";
    return L("El servidor rechazó la petición (HTTP " + status + "). ", "The server rejected the request (HTTP " + status + "). ") +
           body +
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
}

function pinCount(rows) {
  var count = 0;
  rows.forEach(function (g) {
    if (g.key !== "subagents") return;
    g.rows.forEach(function (r) { if (/·\s*(modelo|model)$/.test(r.label) && r.after !== L("(sin definir)", "(unset)")) count += 1; });
  });
  return count;
}

// Issue #749: focus trap and aria-live announcements for the router modals.
// Every focusable node participates in the Tab cycle (not just buttons), and
// save/undo/status results are mirrored into a polite live region.
var FOCUSABLE_SELECTOR = "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])";

function modalChrome(titleText, widthClass) {
  var lastFocus = null;
  try { lastFocus = document.activeElement; } catch (_) {}
  var back = el("div", { className: "fb-backdrop", onclick: function (event) { if (event.target === back) detach(); } });
  var modal = el("div", {
    className: "fb-modal" + (widthClass || ""),
    attrs: { role: "dialog", "aria-modal": "true", "aria-label": titleText }
  });
  var detached = false;
  var onKey = function (event) {
    if (event.key === "Escape") { detach(); return; }
    if (event.key !== "Tab") return;
    // Issue #749: cycle through every focusable node (buttons plus links,
    // inputs, selects, textareas and explicit tab stops), skip disabled ones,
    // and pull focus back inside the modal when it escapes through the chrome.
    var f = Array.prototype.filter.call(
      modal.querySelectorAll(FOCUSABLE_SELECTOR),
      function (n) { return !n.disabled; }
    );
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    var active = document.activeElement;
    if (!modal.contains(active)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); return; }
    if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  };
  function detach() {
    if (detached) return;
    detached = true;
    try { document.removeEventListener("keydown", onKey); } catch (_) {}
    try { if (back.parentNode) back.parentNode.removeChild(back); } catch (_) { back.style.display = "none"; }
    try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch (_) {}
  }
  modal.append(el("div", { className: "fb-modal-head" }, [
    el("strong", { className: "fb-modal-title", textContent: titleText }),
    el("button", { type: "button", className: "fb-modal-close", textContent: "✕", title: L("Cerrar", "Close"), attrs: { "aria-label": L("Cerrar", "Close") }, onclick: detach })
  ]));
  back.append(modal);
  document.body.append(back);
  try { document.addEventListener("keydown", onKey); } catch (_) {}
  return { modal: modal, detach: detach };
}

/**
 * Modal de revisión estilo pre-commit: lista los cambios semánticos como
 * "antes → después" y exige un clic en «Aplicar» para escribir en disco.
 */
function openReviewModal(rows, opts) {
  var chrome = modalChrome(opts.title || L("Revisar cambios", "Review changes"), " rev-modal");
  var modal = chrome.modal;
  if (opts.warning) {
    modal.append(el("p", { className: "rev-warn", textContent: opts.warning }));
  }
  if (!rows.length) {
    modal.append(el("p", { className: "rev-warn", textContent: L("No hay cambios que guardar: lo que ves en pantalla coincide con lo guardado.", "There are no changes to save: what you see on screen matches what is saved.") }));
  }
  rows.forEach(function (g) {
    modal.append(el("div", { className: "fb-group", textContent: g.title }));
    g.rows.forEach(function (r) {
      modal.append(el("div", { className: "rev-row" }, [
        el("span", { className: "rev-label", textContent: r.label }),
        el("span", { className: "rev-values" }, [
          el("span", { className: "rev-before", textContent: r.before }),
          el("span", { className: "rev-arrow", textContent: "→" }),
          el("span", { className: "rev-after", textContent: r.after })
        ])
      ]));
    });
  });
  if (rows.length) {
    var pins = pinCount(rows);
    modal.append(el("p", {
      className: "rev-summary",
      textContent: L("Afectará a ", "Will affect ") + pins + (pins === 1 ? L(" subagente fijado.", " pinned subagent.") : L(" subagentes fijados.", " pinned subagents."))
    }));
    var actions = el("div", { className: "rev-actions" });
    var cancel = el("button", { type: "button", textContent: L("Cancelar", "Cancel"), onclick: chrome.detach });
    var confirm = el("button", { type: "button", className: "primary", textContent: opts.confirmText || L("Aplicar", "Apply") });
    confirm.onclick = function () { confirm.disabled = true; chrome.detach(); opts.onConfirm(); };
    actions.append(cancel, confirm);
    modal.append(actions);
    try { confirm.focus(); } catch (_) {}
  } else {
    var ok = el("button", { type: "button", className: "primary", textContent: L("Cerrar", "Close"), onclick: chrome.detach });
    modal.append(el("div", { className: "rev-actions" }, ok));
    try { ok.focus(); } catch (_) {}
  }
}

function openConflictModal() {
  var chrome = modalChrome(L("Conflicto de guardado", "Save conflict"), " rev-modal");
  var modal = chrome.modal;
  modal.append(el("p", { className: "rev-warn", textContent: L("Otra ventana guardó cambios antes que tú. Elige qué hacer antes de escribir nada.", "Another window saved changes before you. Choose what to do before writing anything.") }));
  var actions = el("div", { className: "rev-actions" });
  actions.append(el("button", {
    type: "button",
    textContent: L("Cancelar", "Cancel"),
    onclick: chrome.detach
  }));
  actions.append(el("button", {
    type: "button",
    textContent: L("Descartar mis cambios", "Discard my changes"),
    title: L("Sustituye lo que tienes en pantalla por lo que está guardado", "Replaces what you have on screen with what is saved"),
    onclick: function () {
      chrome.detach();
      discardPending();
    }
  }));
  var overwrite = el("button", {
    type: "button",
    className: "danger",
    textContent: L("Sobrescribir de todas formas", "Overwrite anyway"),
    title: L("Escribe tus cambios encima de los de la otra ventana", "Writes your changes over the other window's"),
    onclick: function () { chrome.detach(); doSave(true); }
  });
  actions.append(overwrite);
  modal.append(actions);
  try { chrome.modal.querySelector(".fb-modal-close").focus(); } catch (_) {}
}

// Issue #749: polite aria-live region for save/undo/status announcements — begin #749 block
function routerLiveRegion() {
  var region = document.getElementById("fbLiveRegion");
  if (!region) {
    region = el("div", {
      className: "fb-live-region",
      attrs: { id: "fbLiveRegion", "aria-live": "polite", role: "status" }
    });
    document.body.append(region);
  }
  return region;
}

/**
 * Announce a save/undo/status result to screen readers. The region is cleared
 * before writing so repeated identical messages announce again. Fully
 * try/catch-guarded: environments without a DOM (fragment unit sandboxes) stay
 * silent instead of throwing.
 */
function announceStatus(message) {
  try {
    var region = routerLiveRegion();
    region.textContent = "";
    region.textContent = message || "";
  } catch (_) {}
}
// Issue #749: end #749 block

/** Recarga el documento guardado en el servidor como nueva base, sin tocar el disco. */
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
    // Issue #963: scene state lives in the on-demand scene chunk; only reset
    // it once the chunk has landed (the globals do not exist before that).
    if (panelChunks.scene.status === "loaded") {
      sceneSignature = null;
      if (three) disposeScene();
    }
    // Issue #920: the health chunk loads on Routers-tab activation; only
    // re-pull the data when it has already landed.
    if (panelChunks.health.status === "loaded") await loadRouterHealth();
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
  renderFailoverTrail();
  // Issue #920: panel renderers live in on-demand chunks; guard so the eager
  // boot renderAll() before a chunk lands never throws.
  if (typeof renderRouterHealth === "function") renderRouterHealth();
  if (typeof renderRouterHistory === "function") renderRouterHistory();
  renderRoutingDefs();
  // Issue #981 (round 3): the saved-routers panel renderers live in the
  // on-demand routers chunk (/panels/routers.js); primeRoutersChunk() noops
  // until the chunk has landed and re-renders right after it lands.
  primeRoutersChunk();
  renderCatalog();
  renderCatalogDefs();
  renderProviderLabelsEditor();
  renderFilterBar();
  renderFilterBanner();
  renderRecommendations();
  renderCostEstimate();
  // Issue #963 (round 2): the Bench panel renderers (profile card, scatter,
  // leaderboard) and the scene legend live in the on-demand bench-panel and
  // scene chunks. The primers no-op until each chunk has defined its
  // functions; the queued primers re-render right after a chunk lands.
  primeBenchPanelChunk();
  primeSceneChunk();
  // Issue #942: the guide/sources/playground bucket lives in the on-demand
  // guide chunk (/panels/guide.js); primeGuideChunk() noops until it lands.
  primeGuideChunk();
  // Issue #943: the comparator lives in the on-demand compare chunk
  // (/panels/compare.js); refreshModelCompare() is a no-op until it has
  // loaded, so renderAll() never fires /compare/models early.
  if (typeof refreshModelCompare === "function") refreshModelCompare();
}

// Issue #942: fills the guide/sources/playground panel once the guide chunk
// has loaded. Safe to call at any time — each renderer is only invoked when
// the chunk has already defined it.
function primeGuideChunk() {
  if (typeof renderGuide === "function") renderGuide();
  if (typeof renderSources === "function") renderSources();
  if (typeof renderPlaygroundRouters === "function") renderPlaygroundRouters();
}

// Issue #963 (round 2): fills the Bench panel (profile card, scatter plot,
// leaderboard, meta line) once the bench-panel chunk has loaded. Safe to call
// at any time — each renderer is only invoked when the chunk has defined it.
function primeBenchPanelChunk() {
  if (typeof renderProfile === "function") renderProfile();
  if (typeof renderScatter === "function") renderScatter();
  if (typeof renderBenchTable === "function") renderBenchTable();
  if (typeof renderBenchMeta === "function") renderBenchMeta();
}

// Issue #963 (round 2): refreshes the scene legend once the scene chunk has
// loaded (same safe-to-call-anytime contract as primeGuideChunk).
function primeSceneChunk() {
  if (typeof renderSceneLegend === "function") renderSceneLegend();
}

// Issue #981 (round 3): fills the saved-routers panel (cards, undo pill and
// the panel wiring) once the routers chunk has loaded. Safe to call at any
// time — each function is only invoked when the chunk has already defined it,
// and wireRoutersTab() is idempotent (dataset.wired).
function primeRoutersChunk() {
  if (typeof wireRoutersTab === "function") wireRoutersTab();
  if (typeof renderRouters === "function") renderRouters();
}

// Issue #963 (round 2): starts the 3D scene only when the scene chunk has
// landed AND the Scene panel is the visible one.
function primeSceneTab() {
  var panel = document.querySelector('[data-panel="scene"]');
  if (!panel || panel.dataset.active !== "true") return;
  if (typeof ensureScene === "function") ensureScene();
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
  // Issue #963: Scene tab owns the scene chunk — the 3D view only starts once
  // the chunk has landed AND the panel is visible (primeSceneTab noops
  // otherwise, so priming never spins up three.js for a hidden tab).
  if (name === "scene") {
    if (panelChunks.scene.status === "loaded") primeSceneTab();
    else ensurePanelChunk("scene", primeSceneTab);
  }
  if (name === "catalog") renderProviderLabelsEditor();
  // Issue #920: Routers tab owns the on-demand panel chunks — the health
  // chunk also pulls its data on first activation only. Issue #981 (round 3):
  // the routers chunk (cards, editor, undo, wiring) joins the same pattern —
  // primeRoutersChunk runs as soon as the chunk lands.
  if (name === "routers") {
    if (panelChunks.routers.status === "idle") ensurePanelChunk("routers", primeRoutersChunk);
    else ensurePanelChunk("routers");
    if (panelChunks.health.status === "idle") ensurePanelChunk("health", loadRouterHealth);
    else ensurePanelChunk("health");
    ensurePanelChunk("history");
  }
  // Issue #942: Guide tab owns the guide chunk — its content is filled once
  // the chunk lands, and renderAll() keeps it fresh on later refreshes.
  if (name === "guide") {
    if (panelChunks.guide.status === "idle") ensurePanelChunk("guide", primeGuideChunk);
    else ensurePanelChunk("guide");
  }
  // Issue #943: Bench tab owns the compare chunk — the comparator loads its
  // data on first activation only (same pattern as the health chunk).
  if (name === "bench") {
    if (panelChunks.compare.status === "idle") ensurePanelChunk("compare", loadModelCompare);
    else ensurePanelChunk("compare");
    // Issue #963: the Bench panel renderers are an on-demand chunk too; the
    // primer fills profile/scatter/table as soon as it lands.
    ensurePanelChunk("benchPanel", primeBenchPanelChunk);
  }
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

// Issue #771: global keyboard shortcuts — begin #771 block
// Ctrl+S guarda el enrutado (misma acción que «Guardar y aplicar»), "/" abre
// la pestaña Catálogo y enfoca su búsqueda, Alt+1..N cambia de pestaña y,
// desde el issue #790, Ctrl+Enter (Cmd+Enter en Mac) dispara el flujo de
// aplicar router con preview (#772/#780).
// Nunca se disparan cuando el foco está en un campo de texto (input, textarea
// o elemento contenteditable) ni con un modal abierto, de modo que los
// handlers existentes de tablist y modales siguen ganando.
function shortcutTypingTarget(target) {
  var tag = target && target.tagName ? String(target.tagName).toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || Boolean(target && target.isContentEditable);
}

function shortcutModalOpen() {
  try { return Boolean(document.querySelector(".fb-backdrop")); } catch (_) { return false; }
}

// Issue #790: destino de Ctrl/Cmd+Enter — el router activo (el último
// aplicado, issue #68) o, si no hay ninguno, el primero de la lista por
// prioridad. doApplyRouter SIEMPRE abre el modal de preview con su
// confirmación antes del POST /routers/apply, así que el atajo nunca escribe
// en el servidor sin confirmación del usuario. Con el modal de preview ya
// abierto el atajo se ignora (shortcutModalOpen): el botón «Aplicar router»
// queda enfocado y su Enter nativo es la confirmación esperada.
function applyRouterShortcutTarget() {
  // Issue #981 (round 3): activeRouterName() lives in the on-demand routers
  // chunk; before the chunk lands the shortcut falls back to the first router
  // by priority (routers comes from BOOT, not from the chunk).
  var active = typeof activeRouterName === "function" ? activeRouterName() : null;
  if (active) return active;
  if (Array.isArray(routers) && routers.length && routers[0] && routers[0].name) return routers[0].name;
  return null;
}

/**
 * Decide si un keydown activa un atajo global. Devuelve null (ignorar),
 * "save", "search", "apply-router" o { tab: índice 0-based }. Lógica pura:
 * solo lee el evento.
 */
function resolveShortcut(event) {
  if (!event || event.defaultPrevented) return null;
  if (shortcutTypingTarget(event.target)) return null;
  if (shortcutModalOpen()) return null;
  var key = event.key;
  if (key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) return "search";
  if ((event.ctrlKey || event.metaKey) && !event.altKey && (key === "s" || key === "S")) return "save";
  // Issue #790: Ctrl+Enter / Cmd+Enter — el event.key del Enter (teclado
  // principal y numérico) es "Enter" en los navegadores del canvas.
  if ((event.ctrlKey || event.metaKey) && !event.altKey && key === "Enter") return "apply-router";
  if (event.altKey && !event.ctrlKey && !event.metaKey) {
    // Prioriza event.code para no depender de la distribución de teclado
    // (AltGr produce otro event.key en varias distribuciones).
    var m = /^(?:Digit|Numpad)([1-9])$/.exec(String(event.code || ""));
    var digit = m ? m[1] : (/^[1-9]$/.test(key) ? key : null);
    if (digit) return { tab: Number(digit) - 1 };
  }
  return null;
}

function handleGlobalShortcut(event) {
  var action = resolveShortcut(event);
  if (!action) return;
  if (action === "save") {
    event.preventDefault();
    applyRouting();
    return;
  }
  if (action === "apply-router") {
    // Issue #790: mismo flujo que el botón «Aplicar router» de cada tarjeta —
    // preview obligatorio + confirmación; nunca un apply directo.
    var target = applyRouterShortcutTarget();
    event.preventDefault();
    if (!target) {
      // Issue #981 (round 3): setRoutersStatus lives in the on-demand routers
      // chunk; the warn pill is only visible once the panel has loaded.
      if (typeof setRoutersStatus === "function") setRoutersStatus(L("No hay routers que aplicar.", "There are no routers to apply."), "warn");
      return;
    }
    // Issue #981 (round 3): doApplyRouter lives in the on-demand routers
    // chunk — queue the apply behind the chunk load when the tab has not
    // pulled it yet (same ensurePanelChunk pattern as the history buttons).
    if (typeof doApplyRouter === "function") doApplyRouter(target);
    else ensurePanelChunk("routers", function () { doApplyRouter(target); });
    return;
  }
  if (action === "search") {
    event.preventDefault();
    activateTab("catalog");
    var input = document.getElementById("catalogSearch");
    if (input && input.focus) input.focus();
    return;
  }
  var buttons = document.querySelectorAll("#tabs button");
  if (action.tab < buttons.length) {
    event.preventDefault();
    activateTab(buttons[action.tab].dataset.tab);
  }
}

document.addEventListener("keydown", handleGlobalShortcut);
// Issue #771: end #771 block
document.getElementById("apply").addEventListener("click", applyRouting);
document.getElementById("reset").addEventListener("click", resetRouting);
document.getElementById("refresh").addEventListener("click", refreshData);
document.getElementById("refreshCatalog").addEventListener("click", refreshCatalog);
// Issue #769: catálogo grande — aplicar debounce (~150 ms) al buscador para no
// reconstruir thead+tbody en cada tecla. begin #769 block
var CATALOG_SEARCH_DEBOUNCE_MS = 150;
var catalogSearchTimer = null;
document.getElementById("catalogSearch").addEventListener("input", function (event) {
  var value = event.target.value.trim();
  if (catalogSearchTimer !== null) clearTimeout(catalogSearchTimer);
  catalogSearchTimer = setTimeout(function () {
    catalogSearchTimer = null;
    filters.search = value;
    renderCatalog();
  }, CATALOG_SEARCH_DEBOUNCE_MS);
});
// Issue #769: end #769 block
// Issue #897: el placeholder del buscador es un atributo estático, así que no
// puede usar los spans .ie/.ien del resto de textos. Se fija aquí en el idioma
// activo y se registra en langRefreshers para que el toggle ES/EN lo actualice.
function refreshCatalogSearchPlaceholder() {
  var input = document.getElementById("catalogSearch");
  if (input) input.placeholder = L("Buscar por nombre, ID o fabricante…", "Search by name, ID, or vendor…");
}
langRefreshers.push(refreshCatalogSearchPlaceholder);
refreshCatalogSearchPlaceholder();
// Issue #981 (round 3): wireRoutersTab lives in the on-demand routers chunk
// (/panels/routers.js); the guard noops at boot before the chunk lands, and
// activateTab("routers") primes the wiring once it does.
if (typeof wireRoutersTab === "function") wireRoutersTab();

window.addEventListener("beforeunload", function (event) {
  if (!dirty) return;
  event.preventDefault();
  event.returnValue = "";
});

renderAll();

// Issue #177: SSE live updates con reconexión gestionada por el cliente.
// Un status != 200 (p. ej. el 503 por límite de conexiones del servidor) no
// debe abrir el stream: la respuesta se descarta y el backoff del cliente
// reintenta más tarde. Antes esto vivía en EventSource, que además no podía
// mandar headers custom (de ahí el ?token= de #197); con fetch() el token
// viaja en Authorization y el stream se lee a mano del ReadableStream.
// El backoff es exponencial (1s, 2s, 4s, ... con tope ~60s), se reinicia tras
// una apertura correcta. El calculo del retardo es una funcion pura para poder
// unit-testearla (ver test/sse-connection-limit.test.mjs).
// Issue #467: /events exige el token de la instancia en el header
// Authorization: Bearer … (el mismo valor que el header X-Router-Token de los
// POST). El token NO va en la URL: los query params se filtran en logs y
// proxies. El servidor lo compara en tiempo constante.
function sseReconnectDelayMs(attempt) {
  var n = Number(attempt) > 0 ? Math.floor(Number(attempt)) : 1;
  var delay = 1000 * Math.pow(2, n - 1);
  return delay > 60000 ? 60000 : delay;
}

function sseUrl() {
  return "/events";
}

// Issue #214: tras reiniciar el servidor, BOOT.routerToken queda rancio y
// /events responde 403: cada reconexion del backoff de #177 vuelve a un CLOSED
// fatal y el cliente reintenta con el mismo token viejo para siempre, con la UI
// obsoleta y sin avisar. Tras SSE_GIVE_UP_AFTER_FAILURES rechazos consecutivos
// sin ninguna apertura correcta, el cliente se rinde y muestra un banner unico
// con la misma guia del path fetch (friendlyError 401/403): reabrir el panel.
// El token nunca aparece en el aviso. Una apertura correcta (o el regreso desde
// bfcache) oculta el banner y rearma el contador, asi que no hay bucle de aviso
// ni de reconexion infinito.
var SSE_GIVE_UP_AFTER_FAILURES = 5;
var sseStaleBannerShown = false;

function sseStaleTokenText() {
  return L("La conexion en vivo del panel se perdio tras varios reintentos. ",
           "The panel's live connection was lost after several retries. ") +
         friendlyError({ status: 403 });
}

// Issue #236: el DOM es la fuente de verdad del banner. El booleano
// sseStaleBannerShown se mantiene como espejo para los consumidores externos,
// pero show/hide reconcilian siempre con los nodos reales: si otro componente
// quito el nodo sin avisar, show() vuelve a insertarlo; si quedo un nodo
// obsoleto (o duplicado) pese al flag, hide() los barre todos. show() NUNCA
// inserta un segundo banner vivo: en su lugar refresca el texto del nodo
// conectado, con lo que el aviso nunca queda desincronizado del estado real.
function sseStaleBannerConnected(node) {
  if (!node) return false;
  // En un documento real, getElementById solo devuelve nodos conectados. Para
  // stubs de test sin ownerDocument se asume conectado si sigue en un padre.
  if (typeof node.isConnected !== "undefined") return !!node.isConnected;
  return !!node.parentNode;
}

function sseStaleBannerNodes() {
  var nodes = [];
  try {
    var byId = document.getElementById("sseStaleBanner");
    if (byId && sseStaleBannerConnected(byId)) nodes.push(byId);
    var all = document.querySelectorAll("[data-sse-stale-banner]");
    for (var i = 0; i < all.length; i += 1) {
      if (sseStaleBannerConnected(all[i]) && nodes.indexOf(all[i]) === -1) nodes.push(all[i]);
    }
  } catch (ignored) { /* document sin support: nada que reconciliar */ }
  return nodes;
}

function sseShowStaleBanner() {
  if (typeof document === "undefined") return;
  var live = sseStaleBannerNodes();
  if (live.length > 0) {
    // El banner ya esta en el DOM: reconcilia el flag con la realidad y
    // refresca el texto (podria estar obsoleto) en lugar de duplicar nodos.
    var first = live[0];
    var text = sseStaleTokenText();
    if (first.textContent !== text) first.textContent = text;
    for (var i = 1; i < live.length; i += 1) {
      if (live[i].parentNode) live[i].parentNode.removeChild(live[i]);
    }
    sseStaleBannerShown = true;
    return;
  }
  sseStaleBannerShown = true;
  var banner = document.createElement("div");
  banner.id = "sseStaleBanner";
  banner.className = "banner";
  banner.setAttribute("data-sse-stale-banner", "");
  banner.setAttribute("role", "alert");
  banner.textContent = sseStaleTokenText();
  var status = document.getElementById("status");
  var host = status && status.parentNode ? status.parentNode : document.body;
  if (host) host.append(banner);
}

function sseHideStaleBanner() {
  if (typeof document === "undefined") {
    sseStaleBannerShown = false;
    return;
  }
  // Se ejeca aunque el flag estuviera en false: un nodo huerfano (otro
  // componente movio el banner, o el flag se desincronizo) tambien debe morir.
  var nodes = sseStaleBannerNodes();
  for (var i = 0; i < nodes.length; i += 1) {
    if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]);
  }
  sseStaleBannerShown = false;
}

// Issue #467: EventSource no soporta headers custom, asi que el stream se
// abre con fetch() (Authorization: Bearer …) y se parsea el SSE a mano desde
// el ReadableStream. Cada apertura vive en un "handle" propio: abortarlo o
// reemplazarlo marca handle.dead, y los callbacks tardíos de una apertura
// vieja se descartan (nunca interfieren con la conexión actual).
(function connectEvents() {
  var sseAttempt = 0;
  var sseTimer = null;
  var sseSource = null;
  var sseStopped = false;
  function scheduleReconnect() {
    if (sseTimer) clearTimeout(sseTimer);
    sseTimer = null;
    sseAttempt = sseAttempt + 1;
    // Issue #214: rechazos consecutivos sin abrir = token rancio (servidor
    // reiniciado). Dejar de marcar el numero y avisar una sola vez.
    if (sseAttempt >= SSE_GIVE_UP_AFTER_FAILURES) {
      sseStopped = true;
      sseShowStaleBanner();
      return;
    }
    sseTimer = setTimeout(open, sseReconnectDelayMs(sseAttempt));
  }
  // Issue #194: el backoff de #177 deja un setTimeout pendiente que sobrevivía
  // al cierre del panel. stop() cancela el timer y aborta la apertura viva; es
  // idempotente porque pagehide y unload pueden dispararse ambos en el mismo
  // cierre de página.
  function stop() {
    if (sseTimer) {
      clearTimeout(sseTimer);
      sseTimer = null;
    }
    if (sseSource) {
      sseSource.dead = true;
      try { sseSource.controller.abort(); } catch (ignored) {}
      sseSource = null;
    }
  }
  function handleFailure(handle) {
    if (handle.dead) return;
    if (sseSource === handle) sseSource = null;
    // Issue #194: tras el cierre de pagina no se rearma nada.
    if (!sseStopped) scheduleReconnect();
  }
  function dispatchRouting(data) {
    sseAttempt = 0;
    if (dirty) return;
    try {
      // El servidor emite { routing, revision }; se acepta tambien el routing
      // crudo para no romper con versiones anteriores del evento.
      var next = data && data.routing ? data.routing : data;
      // Issue #711: fallback defensivo — solo un objeto plano no-nulo es un
      // estado valido; cualquier otra forma (string, array, null, JSON raro)
      // se descarta sin pisar el estado, savedRouting ni la revision. El
      // contrato versionado vive en renderer/message-contract.mjs.
      if (!next || typeof next !== "object" || Array.isArray(next)) return;
      state = next;
      savedRouting = cloneConfig(next);
      if (data && typeof data.revision === "string") routingRevision = data.revision;
      // Issue #181: sync the routers undo chip from the broadcast depth. Guarded so
      // a page without the routers tab loaded still consumes the routing push.
      if (typeof applyBroadcastRoutersUndos === "function") applyBroadcastRoutersUndos(data);
      renderAll();
    } catch (error) { /* ignore malformed push */ }
  }
  // Parsea un frame SSE (ya sin el separador "\n\n"). Ignora comentarios (":")
  // y el hint "retry:" del servidor: el backoff lo controla el cliente (#177).
  function handleFrame(frame) {
    var type = "";
    var lines = frame.split("\n");
    var dataLines = [];
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      if (line.charAt(line.length - 1) === "\r") line = line.slice(0, -1);
      if (!line || line.charAt(0) === ":") continue;
      var colon = line.indexOf(":");
      var field = colon === -1 ? line : line.slice(0, colon);
      var value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.charAt(0) === " ") value = value.slice(1);
      if (field === "event") type = value;
      else if (field === "data") dataLines.push(value);
    }
    // Issue #711: todo tipo de evento fuera del contrato (renderer/
    // message-contract.mjs) se descarta en silencio: el canvas sigue vivo con
    // el ultimo estado conocido ante mensajes desconocidos o malformados.
    if (type !== "routing" || dataLines.length === 0) return;
    var payload;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch (error) { return; /* ignore malformed push */ }
    dispatchRouting(payload);
  }
  function readStream(handle, body) {
    if (!body || typeof body.getReader !== "function") {
      handleFailure(handle);
      return;
    }
    var reader = body.getReader();
    var decoder = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;
    var buffer = "";
    function pump() {
      reader.read().then(function (result) {
        if (handle.dead) { try { reader.cancel(); } catch (ignored) {} return; }
        if (result.done) { handleFailure(handle); return; }
        buffer += decoder ? decoder.decode(result.value, { stream: true }) : String(result.value || "");
        var sep;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          handleFrame(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
        }
        pump();
      }, function () { handleFailure(handle); });
    }
    pump();
  }
  function open() {
    var handle = {
      dead: false,
      controller: typeof AbortController !== "undefined" ? new AbortController() : null
    };
    sseSource = handle;
    var promise;
    try {
      promise = fetch(sseUrl(), {
        headers: { Authorization: "Bearer " + (ROUTER_TOKEN || "") },
        signal: handle.controller ? handle.controller.signal : undefined
      });
    } catch (error) {
      return; /* fetch unavailable: the page still works, just not live */
    }
    promise.then(function (response) {
      if (handle.dead) return;
      // Status != 200 (403 token rancio, 503 limite): el stream no abre, se
      // descarta el body y el backoff reintenta (#177/#214).
      if (!response || !response.ok) {
        handleFailure(handle);
        return;
      }
      // Apertura correcta: el stream esta vivo, se resetea el backoff y, si el
      // aviso de token rancio estaba visible, ya no procede (issue #214).
      sseAttempt = 0;
      sseHideStaleBanner();
      readStream(handle, response.body);
    }, function () { handleFailure(handle); });
  }
  open();
  // Issue #194: ciclo de vida de la pagina. pagehide cubre el cierre del panel
  // y el paso a bfcache; unload es el respaldo en navegadores sin pagehide.
  // leavePage marca el cierre para que una respuesta tardia no rearme el backoff.
  // pageshow con persisted reabre el stream: la pagina vuelta del bfcache ya
  // tiene la apertura abortada por el navegador y el timer cancelado aqui.
  function leavePage() {
    sseStopped = true;
    stop();
  }
  window.addEventListener("pagehide", leavePage);
  window.addEventListener("unload", leavePage);
  window.addEventListener("pageshow", function (event) {
    if (!event || !event.persisted) return;
    sseStopped = false;
    sseAttempt = 0;
    sseHideStaleBanner();
    open();
  });
})();
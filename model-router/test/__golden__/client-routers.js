// --- routers tab ------------------------------------------------------------

var routerEditorDraft = null;

// Issue #750: selección en lote para exportar/importar varios routers. El
// estado vive en memoria (no se persiste): un nombre fuera de la lista se
// descarta al repintar. Solo se usan elementos de DOM creados con el() y
// textContent — nunca innerHTML.
var bulkSelection = Object.create(null);

/** Marca o desmarca un router concreto en la selección en lote y repinta. */
function setBulkSelection(name, checked) {
  if (checked) bulkSelection[name] = true; else delete bulkSelection[name];
  renderRouters();
}

/** Selecciona (o deselecciona) todos los routers existentes y repinta. */
function setBulkSelectionAll(checked) {
  bulkSelection = Object.create(null);
  if (checked) routers.forEach(function (router) { bulkSelection[router.name] = true; });
  renderRouters();
}

/** Nombres actualmente seleccionados que siguen existiendo en la lista. */
function selectedRouterNames() {
  return Object.keys(bulkSelection).filter(function (name) {
    return routers.some(function (router) { return router.name === name; });
  });
}

function setRoutersStatus(text, tone) {
  var node = document.getElementById("routersStatus");
  if (!node) return;
  node.textContent = text || "";
  if (tone) node.dataset.tone = tone; else delete node.dataset.tone;
  // Issue #767: mirror the routers status text into the polite aria-live
  // region (announceStatus lives in client-modal.mjs), exactly like setStatus
  // does in core-filter-ui.mjs, so bulk-import results
  // («Importando lote de routers…», «N router(s) importados…») and errors
  // reach screen readers. Guarded because unit sandboxes evaluate this
  // fragment without the modal fragment.
  try { announceStatus(text || ""); } catch (_) {}
}

function activeRouterName() {
  return state.activeRouter && state.activeRouter.name ? state.activeRouter.name : null;
}

// Issue #166: indicador de cuántos deshaceres quedan en la pila de snapshots.
// Se pinta con textContent (nunca innerHTML) y se ignora si el nodo no existe.
function renderUndoInfo() {
  var node = document.getElementById("routersUndoInfo");
  if (!node) return;
  node.textContent = routersUndos > 0
    ? L("Deshacer disponible: ", "Undos available: ") + routersUndos
    : L("No queda ningún snapshot que deshacer", "No snapshot left to undo");
  node.dataset.undos = String(routersUndos);
}

/** The /routers payload carries the stack depth; a missing field keeps the last known value. */
function rememberRoutersUndos(payload) {
  if (payload && Number.isFinite(payload.undos)) routersUndos = Math.max(0, Math.trunc(payload.undos));
}

/**
 * Issue #181: the SSE broadcast carries the routers undo-stack depth under the
 * "routersUndos" key. When a mutation lands in another tab, this repaints the
 * local "Deshacer disponible: N" chip. A frame without the field (older server,
 * or a routing-only push) keeps the last known depth, never clobbering it.
 */
function applyBroadcastRoutersUndos(data) {
  if (data && Number.isFinite(data.routersUndos)) routersUndos = Math.max(0, Math.trunc(data.routersUndos));
  renderUndoInfo();
}

// Issue #994: búsqueda y filtro por proveedor en el panel Routers. El estado
// vive en memoria (igual que bulkSelection): filtrar nunca escribe en disco y
// el filtro se reconstruye en cada repintado con los proveedores presentes.
var ROUTERS_SEARCH_DEBOUNCE_MS = 120;
var routersSearchTimer = null;
var routersFilters = { search: "", provider: "all" };

/** Proveedor de un id de modelo: el prefijo antes de "/", como providerOf en core-filtering. */
function routerProviderOf(modelId) {
  var id = String(modelId || "");
  var slash = id.indexOf("/");
  return slash > 0 ? id.slice(0, slash) : "copilot";
}

/** Un router pertenece a un proveedor cuando algún modelo de alguna ruta lo es. */
function routerHasProvider(router, provider) {
  return (router.routes || []).some(function (route) {
    return (route.models || []).some(function (modelId) { return routerProviderOf(modelId) === provider; });
  });
}

/** Un router pasa el filtro si su proveedor coincide y el texto buscado (sin
 *  distinguirse mayúsculas) aparece en nombre, displayName, descripción o en
 *  alguna ruta (nombre, modelos y condición when). */
function routerMatchesFilters(router) {
  if (routersFilters.provider !== "all" && !routerHasProvider(router, routersFilters.provider)) return false;
  var query = routersFilters.search.trim().toLowerCase();
  if (!query) return true;
  var bits = [router.name, router.displayName, router.description];
  (router.routes || []).forEach(function (route) {
    bits.push(route.name, route.when, (route.models || []).join(" "));
  });
  return bits.filter(Boolean).join(" ").toLowerCase().indexOf(query) >= 0;
}

/** Proveedores presentes entre los modelos de los routers actuales, ordenados. */
function routerProviders() {
  var seen = Object.create(null);
  routers.forEach(function (router) {
    (router.routes || []).forEach(function (route) {
      (route.models || []).forEach(function (modelId) { seen[routerProviderOf(modelId)] = true; });
    });
  });
  return Object.keys(seen).sort();
}

/** Rellena el select del filtro de proveedor con «Todos» + los proveedores
 *  presentes y su conteo. Si el proveedor elegido ya no existe entre los
 *  routers, se resetea a «all» para no dejar la lista vacía por un filtro obsoleto. */
function renderRoutersProviderFilter() {
  var select = document.getElementById("routersProviderFilter");
  if (!select) return;
  var providers = routerProviders();
  if (routersFilters.provider !== "all" && providers.indexOf(routersFilters.provider) < 0) {
    routersFilters.provider = "all";
  }
  select.replaceChildren();
  select.append(el("option", { value: "all", textContent: L("Todos", "All") + " (" + routers.length + ")" }));
  providers.forEach(function (provider) {
    var count = routers.filter(function (router) { return routerHasProvider(router, provider); }).length;
    select.append(el("option", { value: provider, textContent: provider + " (" + count + ")" }));
  });
  select.value = routersFilters.provider;
}

function renderRouters() {
  renderUndoInfo();
  renderRoutersProviderFilter();
  var host = clear("routersList");
  if (!host) return;
  var active = activeRouterName();
  var visibleCount = 0;
  routers.forEach(function (router) { if (routerMatchesFilters(router)) visibleCount += 1; });
  if (!routers.length) {
    // Issue #938 (a11y wave 2): sin tarjetas la lista deja de anunciarse
    // como lista (solo queda el mensaje de estado).
    host.setAttribute("role", "presentation");
    host.append(el("p", {
      className: "sub",
      textContent: L("No hay routers guardados en extensions/model-router/routers/. Crea uno con el editor de abajo.",
        "No routers saved under extensions/model-router/routers/. Create one with the editor below.")
    }));
  } else if (visibleCount === 0) {
    // Issue #994: la búsqueda o el filtro de proveedor excluyeron todos los
    // routers — la lista deja de anunciarse como lista y solo queda el aviso,
    // igual que el caso vacío de #938.
    host.setAttribute("role", "presentation");
    host.append(el("p", {
      className: "sub",
      textContent: L("Ningún router coincide con la búsqueda o el filtro de proveedor. Limpia el buscador o elige «Todos» en el filtro de proveedor para verlos de nuevo.",
        "No router matches the search or the provider filter. Clear the search box or pick «All» in the provider filter to see them again.")
    }));
  } else {
    // Issue #938 (a11y wave 2): la pila de tarjetas es una lista ARIA con
    // nombre, y cada router un listitem — los lectores de pantalla anuncian
    // el conteo y el nombre de cada elemento al navegar la lista.
    host.setAttribute("role", "list");
    host.setAttribute("aria-label", L("Routers guardados", "Saved routers"));
    // Issue #750: la selección en lote sobrevive entre repintados, pero un
    // router borrado o renombrado deja de contar.
    Object.keys(bulkSelection).forEach(function (name) {
      if (!routers.some(function (router) { return router.name === name; })) delete bulkSelection[name];
    });
    var selectedCount = Object.keys(bulkSelection).length;
    // Barra de acciones en lote: seleccionar todo + exportar la selección +
    // importar un documento bulk. Se pinta con el()/textContent (nunca
    // innerHTML) y los botones se desactivan cuando no hay selección.
    host.append(el("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", margin: "0 0 10px" } }, [
      el("label", { style: { display: "flex", gap: "4px", alignItems: "center" } }, [
        el("input", {
          type: "checkbox",
          checked: selectedCount === routers.length,
          onchange: function (event) { setBulkSelectionAll(event.target.checked); }
        }),
        el("span", { className: "tiny", textContent: L("Seleccionar todos", "Select all") })
      ]),
      el("span", {
        className: "tiny muted",
        textContent: L(selectedCount + " seleccionado(s)", selectedCount + " selected")
      }),
      el("button", {
        className: "mini",
        textContent: L("Exportar selección", "Export selection"),
        disabled: selectedCount === 0,
        onclick: function () { doExportBulkRouters(); }
      }),
      el("button", {
        className: "mini",
        textContent: L("Importar lote…", "Import bulk…"),
        onclick: function () { doImportBulkProfileFile(); }
      })
    ]));
    routers.forEach(function (router, index) {
      // Issue #994: los routers filtrados no se pintan, pero el índice sobre
      // la lista completa se conserva para ▲/▼ y moveRouter.
      if (!routerMatchesFilters(router)) return;
      var card = el("div", { className: "card", attrs: { role: "listitem" } });
      // Issue #750: casilla de selección por router para el export en lote.
      card.append(el("label", { style: { display: "flex", gap: "4px", alignItems: "center", marginBottom: "6px" } }, [
        el("input", {
          type: "checkbox",
          checked: Boolean(bulkSelection[router.name]),
          onchange: function (event) { setBulkSelection(router.name, event.target.checked); }
        }),
        // Issue #982 (wave 3, a11y r36): el nombre accesible incluye el
        // router; si no, todas las tarjetas repiten el mismo nombre y un
        // lector de pantalla no distingue qué router selecciona la casilla
        // (WCAG 4.1.2 / 2.4.6).
        el("span", {
          className: "tiny muted",
          textContent: L("incluir «" + (router.displayName || router.name) + "» en el export en lote",
            "include «" + (router.displayName || router.name) + "» in bulk export")
        })
      ]));
      card.append(el("strong", { textContent: router.displayName || router.name }));
      if (router.displayName) {
        card.append(el("div", { className: "mono tiny muted", textContent: router.name }));
      }
      var badges = el("div", { style: { margin: "6px 0", display: "flex", gap: "6px", flexWrap: "wrap" } }, [
        el("span", {
          className: "chip",
          textContent: router.switching === "auto" ? L("cambio automático", "auto switching") : L("cambio manual", "manual switching")
        }),
        router.name === active
          ? el("span", { className: "chip", textContent: L("aplicado", "applied") })
          : null
      ].filter(Boolean));
      card.append(badges);
      if (router.description) card.append(el("p", { className: "sub", textContent: router.description }));
      // Issue #858: la lista hace visible la cadena de fallback configurada.
      if (Array.isArray(router.fallbackOrder) && router.fallbackOrder.length) {
        card.append(el("div", {
          className: "tiny muted",
          textContent: "fallback: " + router.fallbackOrder.join(", ")
        }));
      }
      router.routes.forEach(function (route) {
        var bits = [];
        bits.push(el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "4px" } }, [
          el("strong", { textContent: route.name }),
          el("span", {
            className: "tiny",
            textContent: route.models.join(", ") +
              (route.effort ? "  ·  " + route.effort : "") +
              (route.enforcement === "required" ? "  ·  required" : "")
          })
        ]));
        if (route.when) bits.push(el("div", { className: "tiny muted", textContent: "when: " + route.when }));
        if (route.guidance) bits.push(el("div", { className: "tiny muted", textContent: "guidance: " + route.guidance }));
        card.append(bits);
      });
      card.append(el("div", { style: { marginTop: "10px", display: "flex", gap: "6px" } }, [
        (function () {
          // Issue #746: los botones ▲/▼ reordenan la prioridad de la lista;
          // solo se pintan cuando hay más de un router y se desactivan en
          // los extremos. El orden local se persiste vía persistRouterOrder().
          var nav = [];
          if (routers.length > 1) {
            // Issue #982 (wave 3, a11y r36): ids estables para que moveRouter
            // pueda devolver el foco al botón del mismo sentido tras repintar.
            nav.push(el("button", {
              className: "mini", textContent: L("▲ Subir", "▲ Move up"),
              disabled: index === 0,
              attrs: { id: "routerMoveUp" + index },
              onclick: function () { moveRouter(index, -1); }
            }));
            nav.push(el("button", {
              className: "mini", textContent: L("▼ Bajar", "▼ Move down"),
              disabled: index === routers.length - 1,
              attrs: { id: "routerMoveDown" + index },
              onclick: function () { moveRouter(index, 1); }
            }));
          }
          return el("span", { style: { display: "flex", gap: "6px" } }, nav);
        })(),
        el("button", { className: "primary mini", textContent: L("Aplicar router", "Apply router"), onclick: function () { doApplyRouter(router.name); } }),
        el("button", { className: "mini", textContent: L("Editar", "Edit"), onclick: function () { renderRouterEditor(router); } }),
        el("button", { className: "mini", textContent: L("Exportar", "Export"), onclick: function () { doExportRouter(router.name); } }),
        el("button", { className: "danger mini", textContent: L("Borrar", "Delete"), onclick: function (event) { confirmDeleteRouter(event.currentTarget, router.name); } })
      ]));
      host.append(card);
    });
  }
  if (!routerEditorDraft) renderRouterEditor(null);
}

function confirmDeleteRouter(button, name) {
  if (button.dataset.armed) {
    button.textContent = L("Borrar", "Delete");
    delete button.dataset.armed;
    doDeleteRouter(name);
    return;
  }
  button.dataset.armed = "1";
  button.textContent = L("¿Seguro?", "Are you sure?");
}

/**
 * Vuelve el texto de aviso cuando el refresco ha fallado (o ha devuelto una
 * respuesta dudosa) y cadena vacía cuando todo es correcto.
 *
 * Issue #102: ni routers ni routersRevision se tocan si la respuesta no es
 * fiable. Con un routersRevision dudoso, el siguiente /routers/save o
 * /routers/delete envía un baseRevision equivocado y el servidor responde
 * 412 sin que exista un conflicto real.
 */
async function refreshRoutersFromServer() {
  var payload = null;
  try {
    payload = await (await fetch("/routers")).json();
  } catch (_) {
    payload = null;
  }
  if (!payload || !Array.isArray(payload.routers) || typeof payload.revision !== "string" || !payload.revision) {
    return L(" Aviso: no se pudo refrescar la lista de routers; el próximo cambio usará la última revisión conocida.",
             " Warning: could not refresh the routers list; the next change will use the last known revision.");
  }
  routers = payload.routers;
  routersRevision = payload.revision;
  rememberRoutersUndos(payload);
  return "";
}

function adoptRoutersConflict(payload) {
  routers = Array.isArray(payload.routers) ? payload.routers : routers;
  routersRevision = payload.revision || routersRevision;
  renderRouters();
}

// Issue #121: /routers/save responde con el documento canónico que acaba de
// escribir. Si el refresco posterior falla, la lista quedaba desincronizada:
// un router nuevo no aparecía y uno editado seguía mostrando los campos
// viejos, aunque el servidor ya hubiera guardado. Se inserta/actualiza la
// entrada desde esa respuesta, manteniendo el orden alfabético por nombre que
// usa GET /routers (orden de fichero). Solo se invoca cuando el refresco falló:
// si el refresco funcionó, la lista ya viene del servidor.
function mergeSavedRouterIntoRouters(saved) {
  var router = saved && saved.router && typeof saved.router === "object" &&
    typeof saved.router.name === "string" && saved.router.name ? saved.router : null;
  if (!router) return;
  for (var i = 0; i < routers.length; i += 1) {
    if (routers[i] && routers[i].name === router.name) {
      routers[i] = router;
      return;
    }
  }
  var insertAt = routers.length;
  for (var j = 0; j < routers.length; j += 1) {
    if (!routers[j] || String(routers[j].name) > router.name) {
      insertAt = j;
      break;
    }
  }
  routers.splice(insertAt, 0, router);
}

// --- Issue #746: reordenación de prioridad con botones ▲/▼ -------------------
//
// El orden de la lista se materializa como un campo "priority" (entero >= 0)
// en cada documento de router. Al mover una fila, la lista local se reordena
// y persistRouterOrder() renumera las prioridades a 1..N y guarda SOLO los
// routers cuyo priority cambió, encadenando baseRevision igual que
// doSaveRouter (412 → adoptRoutersConflict). El servidor (loadRouters) ya
// ordena por priority, así que el orden viaja ida y vuelta save → reload.

/** La prioridad explícita del router, o -1 cuando el documento no la trae. */
function routerPriorityOf(router) {
  return router && Number.isSafeInteger(router.priority) && router.priority >= 0 ? router.priority : -1;
}

/**
 * Intercambia la fila "index" una posición (delta -1 subir / +1 bajar),
 * repinta la lista y persiste el nuevo orden. Fuera de límites es un no-op.
 */
function moveRouter(index, delta) {
  var target = index + delta;
  if (index < 0 || index >= routers.length || target < 0 || target >= routers.length) return Promise.resolve("");
  var moved = routers.splice(index, 1)[0];
  routers.splice(target, 0, moved);
  renderRouters();
  // Issue #982 (wave 3, a11y r36): el repintado destruye el botón ▲/▼ pulsado
  // y el foco cae a <body> (mismo hallazgo 5 de #938; el comparador #962 ya
  // restauraba el foco tras reordenar). Devolvemos el foco al botón del mismo
  // sentido en la nueva posición del router movido (id estable); si quedó
  // deshabilitado (extremo de la lista), el fallback es el botón opuesto de la
  // misma tarjeta. persistRouterOrder() repinta de nuevo al guardar, así que
  // se restaura también al asentarse.
  var focusId = delta < 0 ? "routerMoveUp" + target : "routerMoveDown" + target;
  var fallbackId = delta < 0 ? "routerMoveDown" + target : "routerMoveUp" + target;
  function restoreMoveFocus() {
    var btn = document.getElementById(focusId);
    if (btn && btn.disabled) btn = document.getElementById(fallbackId);
    if (btn && !btn.disabled && typeof btn.focus === "function") {
      try { btn.focus(); } catch (_) { /* el foco es best-effort */ }
    }
  }
  restoreMoveFocus();
  var settled = persistRouterOrder();
  return Promise.resolve(settled).then(function (warning) {
    restoreMoveFocus();
    return warning;
  });
}

/**
 * Renumbra las prioridades a 1..N según el orden local y guarda los routers
 * desincronizados uno a uno por /routers/save (mismo flujo de baseRevision
 * que doSaveRouter: el 412 se adopta con adoptRoutersConflict). Devuelve el
 * texto de aviso del refresco posterior (cadena vacía cuando todo es correcto).
 */
async function persistRouterOrder() {
  var changed = [];
  for (var i = 0; i < routers.length; i += 1) {
    if (routerPriorityOf(routers[i]) !== i + 1) {
      changed.push({ router: routers[i], priority: i + 1 });
    }
  }
  if (!changed.length) return "";
  var warning = "";
  try {
    for (var c = 0; c < changed.length; c += 1) {
      var entry = changed[c];
      var doc = {
        version: 1,
        name: entry.router.name,
        switching: entry.router.switching === "auto" ? "auto" : "manual",
        priority: entry.priority,
        routes: Array.isArray(entry.router.routes) ? entry.router.routes : []
      };
      if (entry.router.displayName) doc.displayName = entry.router.displayName;
      if (entry.router.description) doc.description = entry.router.description;
      // Issue #146: preserve the rename hint so a reorder can never orphan
      // or rename a router file behind the user's back.
      doc.baseRevision = routersRevision;
      var saved = await post("/routers/save", doc);
      if (saved && typeof saved.revision === "string" && saved.revision) routersRevision = saved.revision;
      rememberRoutersUndos(saved);
    }
    warning = await refreshRoutersFromServer();
    renderAll();
    setRoutersStatus(L("Orden de routers guardado.", "Router order saved.") + warning, warning ? "warn" : "ok");
  } catch (error) {
    if (error.status === 412 && error.payload) {
      adoptRoutersConflict(error.payload);
      setRoutersStatus(error.payload.error || L("Conflicto de revisión en routers; recarga la página.", "Routers revision conflict; reload the page."), "err");
      return "";
    }
    setRoutersStatus(L("No se pudo guardar el orden de routers: ", "Could not save the router order: ") + friendlyError(error), "err");
    return "";
  }
  return warning;
}

// Issue #119: "Aplicar router" reemplaza todo el routing en memoria por el del
// servidor, así que descarta sin aviso los cambios locales sin guardar y deja la
// pestaña marcada como sucia sobre el estado del servidor (el modal de revisión
// listaba entonces los cambios ya aplicados como pendientes). Issue #772: el
// aviso ahora vive dentro del modal de preview (siempre se muestra antes de
// escribir), y tras un apply correcto se rebasa savedRouting y se limpia dirty
// con el mismo patrón que usan guardar/deshacer/refrescar (ver applyRouter).

// Issue #772: dry-run de POST /routers/apply. El preview se calcula en el
// servidor con la lógica pura de merge (nada se persiste) y el modal pinta el
// diff con DOM seguro (mismo patrón que el preview de import, #747) antes de
// confirmar; solo «Aplicar router» ejecuta el POST.
function applyPreviewRoleLabel(role) {
  var labels = {
    orchestrate: L("orquestar", "orchestrate"),
    plan: L("planificar", "plan"),
    execute: L("ejecutar", "execute"),
    verify: L("verificar", "verify")
  };
  return labels[role] || role;
}

function applyPreviewDescribePin(pin) {
  if (!pin || typeof pin.model !== "string" || !pin.model) return L("(sin pin)", "(unpinned)");
  var text = pin.model;
  if (pin.effort) text += " · " + L("effort", "effort") + ": " + pin.effort;
  return text;
}

/** Pinta el diff del apply dentro del modal de confirmación (solo DOM seguro). */
function renderApplyPreviewDiff(preview, host) {
  if (!host) return;
  host.append(el("h4", { className: "tiny", textContent: L("Preview de cambios", "Change preview") }));
  var diff = preview && preview.diff;
  if (!diff || !diff.changed) {
    host.append(el("p", {
      className: "sub",
      textContent: L(
        "El enrutado ya coincide con lo que este router aplicaría: no cambiará nada.",
        "The routing already matches what this router would apply: nothing will change.")
    }));
    return;
  }
  if (Array.isArray(diff.roles)) {
    diff.roles.forEach(function (change) {
      host.append(el("div", {
        className: "mono tiny",
        textContent: "· " + applyPreviewRoleLabel(change.role) + ": " +
          applyPreviewDescribePin(change.from) + " → " + applyPreviewDescribePin(change.to)
      }));
    });
  }
  if (diff.activeRouter) {
    host.append(el("div", {
      className: "mono tiny",
      textContent: "· " + L("router activo", "active router") + ": " +
        (diff.activeRouter.from || L("(ninguno)", "(none)")) + " → " +
        (diff.activeRouter.to || L("(ninguno)", "(none)"))
    }));
  }
  var unresolved = preview && Array.isArray(preview.unresolved) ? preview.unresolved : [];
  if (unresolved.length) {
    host.append(el("div", {
      className: "mono tiny muted",
      textContent: "· " + L("sin resolver (se quedarán sin pin): ", "unresolved (will stay unpinned): ") + unresolved.join(", ")
    }));
  }
}

function confirmApplyPreview(preview, name) {
  var chrome = modalChrome(L("Aplicar router", "Apply router"), " rev-modal");
  var modal = chrome.modal;
  modal.append(el("p", {
    className: "rev-warn",
    textContent: L(
      "Revisa el preview: «Aplicar router» sobrescribe los pines de roles en el servidor. ¿Continuar?",
      "Review the preview: \"Apply router\" overwrites the role pins on the server. Continue?")
  }));
  // Issue #119: aplicar sustituye el routing en memoria por el del servidor, así
  // que los cambios sin guardar de pantalla se descartan; el aviso va en este
  // mismo modal (antes era un confirm aparte) porque el preview ya se muestra
  // siempre antes de escribir.
  if (dirty) {
    modal.append(el("p", {
      className: "rev-warn",
      textContent: L(
        "Además hay cambios sin guardar en pantalla: aplicar el router los descartará.",
        "There are also unsaved changes on screen: applying the router will discard them.")
    }));
  }
  var diffHost = el("div", {});
  modal.append(diffHost);
  renderApplyPreviewDiff(preview, diffHost);
  var actions = el("div", { className: "rev-actions" });
  actions.append(el("button", { type: "button", textContent: L("Cancelar", "Cancel"), onclick: chrome.detach }));
  var go = el("button", { type: "button", className: "danger", textContent: L("Aplicar router", "Apply router") });
  go.onclick = function () { go.disabled = true; chrome.detach(); return applyRouter(name); };
  actions.append(go);
  modal.append(actions);
  try { go.focus(); } catch (_) {}
}

async function fetchApplyPreview(name) {
  var response = await fetchWithTimeout("/routers/apply-preview?name=" + encodeURIComponent(name));
  var payload = null;
  try { payload = await response.json(); } catch (_) { /* sin cuerpo JSON */ }
  if (!response.ok) {
    var error = new Error(payload && payload.error ? payload.error : "HTTP " + response.status);
    error.status = response.status;
    if (payload && typeof payload.error === "string") error.serverError = payload.error;
    if (payload && typeof payload.code === "string") error.code = payload.code;
    if (payload) error.payload = payload;
    throw error;
  }
  return payload;
}

// Issue #799: guard in-flight compartido por los dos disparos de doApplyRouter
// (Ctrl/Cmd+Enter y el botón «Aplicar router» por tarjeta). Entre la pulsación
// y la apertura del modal hay un await fetchApplyPreview sin proteger: el
// modal aún no existe, shortcutModalOpen no bloquea y una segunda pulsación
// disparaba un segundo preview que apilaba dos modales y doblegaba el
// POST /routers/apply al confirmar ambos.
var applyPreviewInFlight = false;

async function doApplyRouter(name) {
  // Issue #772: el dry-run primero; el POST /routers/apply solo ocurre tras
  // confirmar el diff en el modal.
  if (applyPreviewInFlight) return;
  applyPreviewInFlight = true;
  setRoutersStatus(L("Calculando preview…", "Computing preview…"));
  try {
    var preview;
    try {
      preview = await fetchApplyPreview(name);
    } catch (error) {
      setRoutersStatus(L("No se pudo calcular el preview del router: ", "Could not compute the router preview: ") + friendlyError(error), "err");
      return;
    }
    confirmApplyPreview(preview, name);
  } finally {
    // Issue #799: limpiar el flag en finally — tanto si el preview resuelve
    // como si falla — para que el siguiente disparo pueda volver a intentar.
    applyPreviewInFlight = false;
  }
}

async function applyRouter(name) {
  setRoutersStatus(L("Aplicando router…", "Applying router…"));
  try {
    var payload = await post("/routers/apply", { name: name });
    state = JSON.parse(JSON.stringify(payload.routing));
    // Issue #119: la pestaña ya refleja lo que el servidor acaba de escribir, así
    // que no hay nada pendiente. Se rebasa el diff de revisión sobre el routing
    // aplicado y se quita el flag de sucio, igual que hacen guardar/deshacer.
    savedRouting = JSON.parse(JSON.stringify(state));
    dirty = false;
    // Issue #102: /routers/apply devuelve la revisión de routing.json, no la de
    // routers/. Asignarla a routersRevision convertía el siguiente save/delete
    // en un 412 espurio; la revisión de routers solo la fija /routers.
    routingRevision = payload.revision || routingRevision;
    var refreshWarning = await refreshRoutersFromServer();
    renderAll();
    // /routers/apply responde matched como mapa {rol: nombre de ruta}; al
    // tratarse de un objeto, el join anterior lanzaba TypeError y el apply
    // se mostraba como fallo aunque hubiera tenido éxito.
    var matchMap = payload.matched && typeof payload.matched === "object" ? payload.matched : {};
    var matched = Object.keys(matchMap).map(function (role) { return role + "→" + matchMap[role]; }).join(", ");
    var unresolved = Array.isArray(payload.unresolved) ? payload.unresolved : [];
    var message = L("Router «" + name + "» aplicado. Roles actualizados: ", "Applied router «" + name + "». Updated roles: ") + matched;
    if (unresolved.length) {
      message += L(". Sin resolver (no se tocaron): ", ". Unresolved (untouched): ") + unresolved.join(", ");
    }
    // Issue #120: apply persisted but a post-persist step degraded (200, not 500).
    var degradedWarn = typeof payload.warning === "string" ? payload.warning : "";
    if (degradedWarn) message += L(". ", ". ") + degradedWarn;
    if (refreshWarning) message += refreshWarning;
    setRoutersStatus(message, (degradedWarn || refreshWarning) ? "warn" : "ok");
  } catch (error) {
    setRoutersStatus(L("No se pudo aplicar el router: ", "Could not apply the router: ") + friendlyError(error), "err");
  }
}

async function doDeleteRouter(name) {
  try {
    var payload = await post("/routers/delete", { name: name, baseRevision: routersRevision });
    routersRevision = payload.revision || routersRevision;
    rememberRoutersUndos(payload);
    if (routerEditorDraft && routerEditorDraft.name === name) routerEditorDraft = null;
    var refreshWarning = await refreshRoutersFromServer();
    renderAll();
    setRoutersStatus(
      L("Router «", "Deleted router «") + name + L("» borrado.", "» deleted.") +
        L(" Puedes deshacer el cambio (", " You can undo the change (") + routersUndos +
        L(" deshaceres disponibles).", " undos available).") + refreshWarning,
      refreshWarning ? "warn" : "ok"
    );
  } catch (error) {
    if (error.status === 412 && error.payload) {
      adoptRoutersConflict(error.payload);
      setRoutersStatus(error.payload.error || L("Conflicto de revisión en routers; recarga la página.", "Routers revision conflict; reload the page."), "err");
      return;
    }
    setRoutersStatus(L("No se pudo borrar el router: ", "Could not delete the router: ") + friendlyError(error), "err");
  }
}

async function doUndoRouters() {
  try {
    var payload = await post("/routers/undo", {});
    routers = Array.isArray(payload.routers) ? payload.routers : routers;
    routersRevision = payload.revision || routersRevision;
    rememberRoutersUndos(payload);
    routerEditorDraft = null;
    renderAll();
    var left = routersUndos > 0
      ? L(". Quedan ", ". ") + routersUndos + L(" deshaceres más.", " more undos left.")
      : L(". La pila de snapshots queda vacía: un deshacer adicional responde que no hay versión anterior.", ". The snapshot stack is now empty: another undo reports there is no previous version.");
    setRoutersStatus(
      L("Snapshot completo de routers restaurado: los routers vuelven al estado guardado justo antes del último cambio",
        "Full routers snapshot restored: routers are back to the state saved right before the last change") + left,
      "ok"
    );
  } catch (error) {
    setRoutersStatus(L("No se pudo deshacer: ", "Could not undo: ") + friendlyError(error), "err");
  }
}

function blankRouterRoute() {
  return { name: "", models: "", effort: "", when: "", guidance: "", enforcement: "preferred" };
}

function cloneRouterForEditor(router) {
  var copy = {
    name: router.name,
    displayName: router.displayName || "",
    description: router.description || "",
    switching: router.switching === "auto" ? "auto" : "manual",
    routes: router.routes.map(function (route) {
      return {
        name: route.name || "",
        models: (route.models || []).join(", "),
        effort: route.effort || "",
        when: route.when || "",
        guidance: route.guidance || "",
        enforcement: route.enforcement === "required" ? "required" : "preferred"
      };
    })
  };
  // Issue #746: la edición no debe perder la prioridad que dan los botones ▲/▼.
  if (Number.isSafeInteger(router.priority)) copy.priority = router.priority;
  // Issue #858: sin esto, abrir «Editar» y guardar perdería la cadena de
  // fallback del documento (fallbackOrder, #838) al re-clonar para el editor.
  copy.fallbackOrder = Array.isArray(router.fallbackOrder) ? router.fallbackOrder.slice() : [];
  // Issue #956: el draft recuerda el nombre del router original. Los repintados
  // de «Quitar ruta»/«+ Añadir ruta» re-entrar en renderRouterEditor sin
  // argumentos; con este marcador el editor sigue en modo edición y
  // doSaveRouter conserva originalName (#146: sin él, renombrar tras quitar
  // una ruta creaba un fichero huérfano en routers/).
  copy.originalName = router.name;
  return copy;
}

function renderRouterEditor(router) {
  routerEditorDraft = router ? cloneRouterForEditor(router) : (routerEditorDraft || {
    name: "", displayName: "", description: "", switching: "manual", routes: [blankRouterRoute()], fallbackOrder: []
  });
  var draft = routerEditorDraft;
  // Issue #956: modo edición = draft clonado de un router existente (lleva
  // originalName). Se deriva del draft, no del argumento: «Quitar ruta» y
  // «+ Añadir ruta» repintan con renderRouterEditor(null) y antes eso
  // reseteaba el editor a «Nuevo router» (nombre re-habilitado y
  // doSaveRouter(null), perdiendo originalName).
  var editing = Boolean(draft.originalName);
  var host = clear("routerEditor");
  if (!host) return;

  function textField(labelEs, labelEn, key) {
    return el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
      el("span", { className: "tiny muted", textContent: L(labelEs, labelEn) }),
      el("input", {
        type: "text", value: draft[key], oninput: function (event) { draft[key] = event.target.value; }
      })
    ]);
  }

  var head = el("div", {}, [
    el("h3", { textContent: editing ? L("Editar router", "Edit router") : L("Nuevo router", "New router") }),
    textField("Nombre", "Name", "name")
  ]);
  if (editing) {
    // Renombrar dejaría el fichero anterior huérfano; el nombre se fija al editar.
    head.lastChild.lastChild.disabled = true;
  }
  host.append(head);
  host.append(textField("Título visible", "Display title", "displayName"));
  host.append(textField("Descripción", "Description", "description"));

  var switching = el("select", { onchange: function (event) { draft.switching = event.target.value; } }, [
    el("option", { value: "manual", textContent: L("manual (se aplica a mano)", "manual (applied by hand)") }),
    el("option", { value: "auto", textContent: L("auto (el decisor elige por etapa)", "auto (the decider picks per stage)") })
  ]);
  switching.value = draft.switching;
  host.append(el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
    el("span", { className: "tiny muted", textContent: L("Modo de cambio", "Switching mode") }),
    switching
  ]));

  var routesHost = el("div", {});
  draft.routes.forEach(function (route, index) {
    // Issue #938 (a11y wave 2): cada fila de ruta es un grupo ARIA con
    // nombre — los campos que contiene (inputs/selects con <label>) quedan
    // agrupados y anunciados como «Ruta N».
    var row = el("div", {
      className: "card",
      style: { marginTop: "8px" },
      attrs: { role: "group", "aria-label": L("Ruta " + (index + 1), "Route " + (index + 1)) }
    });
    row.append(el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
      el("span", { className: "tiny muted", textContent: L("Nombre de ruta", "Route name") }),
      el("input", { type: "text", value: route.name, oninput: function (event) { route.name = event.target.value; } })
    ]));
    row.append(el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
      el("span", { className: "tiny muted", textContent: L("Modelos (separados por coma)", "Models (comma-separated)") }),
      el("input", { type: "text", value: route.models, oninput: function (event) { route.models = event.target.value; } })
    ]));

    var effortOptions = [""].concat(effortLevels);
    var effort = el("select", { onchange: function (event) { route.effort = event.target.value; } });
    effortOptions.forEach(function (value) {
      var option = el("option", { value: value, textContent: value || L("(heredado)", "(inherit)") });
      if (value === route.effort) option.selected = true;
      effort.append(option);
    });
    row.append(el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
      el("span", { className: "tiny muted", textContent: L("Esfuerzo", "Effort") }),
      effort
    ]));

    row.append(el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
      el("span", { className: "tiny muted", textContent: "when" }),
      el("input", { type: "text", value: route.when, oninput: function (event) { route.when = event.target.value; } })
    ]));
    row.append(el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
      el("span", { className: "tiny muted", textContent: "guidance" }),
      el("input", { type: "text", value: route.guidance, oninput: function (event) { route.guidance = event.target.value; } })
    ]));

    var enforcement = el("select", { onchange: function (event) { route.enforcement = event.target.value; } });
    modelPolicies.forEach(function (value) {
      var option = el("option", { value: value, textContent: value });
      if (value === route.enforcement) option.selected = true;
      enforcement.append(option);
    });
    enforcement.value = route.enforcement;
    row.append(el("label", { className: "meter", style: { gridTemplateColumns: "120px minmax(0, 1fr)" } }, [
      el("span", { className: "tiny muted", textContent: L("Exigencia", "Enforcement") }),
      enforcement
    ]));

    if (draft.routes.length > 1) {
      row.append(el("button", {
        className: "danger mini",
        textContent: L("Quitar ruta", "Remove route"),
        onclick: function () {
          // Issue #938: el repintado debe conservar el draft ya mutado. Pasar
          // "router || draft" re-clonaba desde el snapshot anterior y el
          // splice (y cualquier edición tecleada) se perdía en el repintado.
          draft.routes.splice(index, 1);
          renderRouterEditor(null);
          // Issue #938 (a11y wave 2): el repintado destruye el botón pulsado;
          // sin esto el foco caería al <body> y el usuario de teclado perdería
          // su sitio. Vuelve al botón «+ Añadir ruta» (id estable, único).
          var addRoute = document.getElementById("routerAddRoute");
          if (addRoute && typeof addRoute.focus === "function") {
            try { addRoute.focus(); } catch (_) { /* nodo no enfocable */ }
          }
        }
      }));
    }
    routesHost.append(row);
  });
  host.append(routesHost);

  // Issue #858: cadena de fallback del router, antes solo editable a mano en
  // routing.json. Reusa el picker de catálogo y los chips de la pestaña de
  // routing (fallbackRow/openFallbackPicker — mismo <script> global en la
  // página real) y pinta solo su sección para no re-clonar el draft vía
  // renderRouterEditor. Los harnesses que montan CLIENT_ROUTERS sin el chunk
  // de routing (bench-renderer) no tienen esos helpers: la sección degrada a
  // ausente en vez de romper el render del editor.
  if (typeof fallbackRow === "function" && typeof openFallbackPicker === "function") {
    var fallbackHost = el("div", {});
    function paintRouterFallback() {
      fallbackHost.replaceChildren();
      fallbackRow("120px", fallbackHost,
        function () { return draft.fallbackOrder || []; },
        paintRouterFallback,
        function (next) { draft.fallbackOrder = next; });
    }
    paintRouterFallback();
    host.append(fallbackHost);
  }

  host.append(el("div", { style: { marginTop: "8px", display: "flex", gap: "6px" } }, [
    el("button", {
      className: "mini", textContent: L("+ Añadir ruta", "+ Add route"),
      attrs: { id: "routerAddRoute" },
      onclick: function () {
        draft.routes.push(blankRouterRoute());
        // Issue #938: igual que en «Quitar ruta» — re-clonar desde el snapshot
        // anterior perdía el push y cualquier edición tecleada del draft.
        renderRouterEditor(null);
      }
    }),
    el("button", {
      // Issue #956: originalName se deriva del draft (sobrevive a los
      // repintados de quitar/añadir ruta), no del argumento del render.
      className: "primary", textContent: editing ? L("Guardar cambios", "Save changes") : L("Guardar router", "Save router"),
      onclick: function () { doSaveRouter(editing ? draft.originalName : null); }
    })
  ]));
}

async function doSaveRouter(originalName) {
  var draft = routerEditorDraft;
  var name = (draft.name || "").trim();
  var doc = { version: 1, name: name, switching: draft.switching === "auto" ? "auto" : "manual" };
  if (draft.displayName && draft.displayName.trim()) doc.displayName = draft.displayName.trim();
  if (draft.description && draft.description.trim()) doc.description = draft.description.trim();
  // Issue #746: conserva la prioridad del reorder para que editar no la pierda.
  if (Number.isSafeInteger(draft.priority) && draft.priority >= 0) doc.priority = draft.priority;
  doc.routes = draft.routes
    .filter(function (route) { return (route.name || "").trim(); })
    .map(function (route) {
      var entry = {
        name: route.name.trim(),
        models: String(route.models || "").split(",").map(function (m) { return m.trim(); }).filter(Boolean)
      };
      if (route.effort) entry.effort = route.effort;
      if ((route.when || "").trim()) entry.when = route.when.trim();
      if ((route.guidance || "").trim()) entry.guidance = route.guidance.trim();
      if (route.enforcement === "required") entry.enforcement = "required";
      return entry;
    });
  // Issue #858: la cadena de fallback se persiste tal cual la eligió el picker
  // (ids del catálogo). Vacía = ausente (sin failover, #838); el servidor la
  // vuelve a validar contra el catálogo en /routers/save (pins-unconfirmed).
  var fallbackOrder = (Array.isArray(draft.fallbackOrder) ? draft.fallbackOrder : [])
    .filter(function (id) { return typeof id === "string" && id.trim(); });
  if (fallbackOrder.length) doc.fallbackOrder = fallbackOrder;
  // Issue #146: cuando este guardado renombra el router, el servidor necesita el
  // nombre anterior para borrar el fichero previo en vez de dejarlo huérfano.
  if (originalName && originalName !== name) doc.originalName = originalName;
  doc.baseRevision = routersRevision;
  try {
    var saved = await post("/routers/save", doc);
    // La respuesta de /routers/save trae la revisión nueva de routers/: es
    // fiable, así que no depende del refresco posterior para acertarla.
    if (saved && typeof saved.revision === "string" && saved.revision) routersRevision = saved.revision;
    rememberRoutersUndos(saved);
    routerEditorDraft = null;
    var refreshWarning = await refreshRoutersFromServer();
    // Issue #121: con el refresh caído la lista se sincroniza con el router
    // canónico que devolvió el propio save; sin ese respaldo el guardado no se
    // veía hasta el siguiente refresco bueno.
    if (refreshWarning) mergeSavedRouterIntoRouters(saved);
    renderAll();
    setRoutersStatus(
      L("Router «", "Saved router «") + name + L("» guardado.", "» saved.") + refreshWarning,
      refreshWarning ? "warn" : "ok"
    );
  } catch (error) {
    if (error.status === 412 && error.payload) {
      adoptRoutersConflict(error.payload);
      setRoutersStatus(error.payload.error || L("Conflicto de revisión en routers; recarga la página.", "Routers revision conflict; reload the page."), "err");
      return;
    }
    setRoutersStatus(L("No se pudo guardar el router: ", "Could not save the router: ") + friendlyError(error), "err");
  }
}

// Issue #642: export/import de perfiles de routing. El export descarga el JSON
// portable que devuelve el servidor (saneado: nunca incluye secretos); el import
// pasa por un modal de confirmación y el servidor valida el perfil antes de
// escribir — los routers quedan revertibles en un solo paso de «Deshacer».
async function doExportProfile() {
  try {
    var response = await fetchWithTimeout("/routers/export");
    if (!response.ok) {
      var error = new Error("HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    var profile = await response.json();
    var blob = new Blob([JSON.stringify(profile, null, 2) + "\n"], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "copilot-model-router-profile.json";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setRoutersStatus(L("Perfil exportado a «copilot-model-router-profile.json» (sin secretos).", "Profile exported to «copilot-model-router-profile.json» (no secrets)."), "ok");
  } catch (error) {
    setRoutersStatus(L("No se pudo exportar el perfil: ", "Could not export the profile: ") + friendlyError(error), "err");
  }
}

function doImportProfile() {
  var input = document.createElement("input");
  input.type = "file";
  input.accept = ".json,application/json";
  input.onchange = function () {
    var file = input.files && input.files[0];
    if (!file) return;
    file.text().then(function (raw) {
      var profile;
      try {
        profile = JSON.parse(raw);
      } catch (_) {
        setRoutersStatus(L("El fichero no contiene un JSON válido.", "The file does not contain valid JSON."), "err");
        return;
      }
      // Issue #736: a single-router profile takes a narrower confirm flow —
      // it only adds/replaces one router, never touches routing.json.
      if (profile && profile.format === "copilot-model-router-router-profile") {
        confirmImportRouterProfile(profile);
        return;
      }
      // Issue #750: a bulk profile only adds/replaces routers, so it takes its
      // own confirm flow too instead of the routing-replacing import.
      if (profile && profile.format === "copilot-model-router-bulk-router-profile") {
        confirmImportBulkProfile(profile);
        return;
      }
      confirmImportProfile(profile);
    }).catch(function () {
      setRoutersStatus(L("No se pudo leer el fichero.", "Could not read the file."), "err");
    });
  };
  input.click();
}

// --- Issue #747: preview diff de importación -------------------------------
//
// Antes de confirmar un import el modal muestra qué routers se crearán, se
// actualizarán o se conservarán, con los cambios de campo (título visible,
// descripción, modo de cambio, prioridad, pins/rutas) contra la lista actual.
// Las funciones de cómputo devuelven objetos planos para poder testearlas sin
// DOM; el render usa solo DOM seguro (el()/textContent, nunca innerHTML).
//
// Entrada del diff: { name, action: "add" | "update" | "keep", changes: [...] }
// Cada change: { kind: "field" | "route-added" | "route-removed",
//                route: string|null, field: string|null, from, to }

/** Forma comparable de un router: solo los campos que el diff muestra. */
function importDiffRouterShape(router) {
  var source = router && typeof router === "object" ? router : {};
  var routes = Array.isArray(source.routes) ? source.routes : [];
  return {
    displayName: typeof source.displayName === "string" ? source.displayName : "",
    description: typeof source.description === "string" ? source.description : "",
    switching: source.switching === "auto" ? "auto" : "manual",
    priority: Number.isSafeInteger(source.priority) && source.priority >= 0 ? source.priority : null,
    routes: routes.map(function (route) {
      var entry = route && typeof route === "object" ? route : {};
      return {
        name: typeof entry.name === "string" ? entry.name : "",
        models: (Array.isArray(entry.models) ? entry.models : []).join(","),
        effort: typeof entry.effort === "string" ? entry.effort : "",
        when: typeof entry.when === "string" ? entry.when : "",
        guidance: typeof entry.guidance === "string" ? entry.guidance : "",
        enforcement: entry.enforcement === "required" ? "required" : "preferred"
      };
    })
  };
}

/** Lista de cambios de campo entre el router actual y el que llega en el perfil. */
function importDiffRouterFields(before, after) {
  var a = importDiffRouterShape(before);
  var b = importDiffRouterShape(after);
  var changes = [];
  ["displayName", "description", "switching", "priority"].forEach(function (field) {
    if (a[field] !== b[field]) changes.push({ kind: "field", route: null, field: field, from: a[field], to: b[field] });
  });
  function byName(list) {
    var map = {};
    list.forEach(function (route) { map[route.name] = route; });
    return map;
  }
  var beforeRoutes = byName(a.routes);
  var afterRoutes = byName(b.routes);
  Object.keys(afterRoutes).forEach(function (name) {
    if (!beforeRoutes[name]) {
      changes.push({ kind: "route-added", route: name, field: null, from: null, to: afterRoutes[name].models });
      return;
    }
    ["models", "effort", "when", "guidance", "enforcement"].forEach(function (field) {
      if (beforeRoutes[name][field] !== afterRoutes[name][field]) {
        changes.push({ kind: "field", route: name, field: field, from: beforeRoutes[name][field], to: afterRoutes[name][field] });
      }
    });
  });
  Object.keys(beforeRoutes).forEach(function (name) {
    if (!afterRoutes[name]) {
      changes.push({ kind: "route-removed", route: name, field: null, from: beforeRoutes[name].models, to: null });
    }
  });
  return changes;
}

/** Diff para un perfil de router suelto (issue #736): toca solo ese router. */
function computeImportRouterDiff(profile, currentRouters) {
  var incoming = profile && profile.router && typeof profile.router === "object" ? profile.router : null;
  var current = Array.isArray(currentRouters) ? currentRouters : [];
  var entries = [];
  if (!incoming || typeof incoming.name !== "string" || !incoming.name) return { mode: "router", entries: entries };
  var existing = null;
  current.forEach(function (router) { if (router && router.name === incoming.name) existing = router; });
  if (!existing) {
    entries.push({ name: incoming.name, action: "add", changes: [] });
  } else {
    var changes = importDiffRouterFields(existing, incoming);
    entries.push({ name: incoming.name, action: changes.length ? "update" : "keep", changes: changes });
  }
  current.forEach(function (router) {
    if (router && typeof router.name === "string" && router.name !== incoming.name) {
      entries.push({ name: router.name, action: "keep", changes: [] });
    }
  });
  return { mode: "router", entries: entries };
}

/**
 * Diff para un perfil completo (issue #642). El servidor no borra routers al
 * importar: los que no están en el perfil se conservan tal cual ("keep"), así
 * que el preview nunca promete borrados que el import no ejecuta.
 */
function computeImportProfileDiff(profile, currentRouters) {
  var current = Array.isArray(currentRouters) ? currentRouters : [];
  var incoming = profile && Array.isArray(profile.routers) ? profile.routers : [];
  var entries = [];
  incoming.forEach(function (router) {
    var name = router && typeof router.name === "string" ? router.name : "";
    if (!name) return;
    var existing = null;
    current.forEach(function (entry) { if (entry && entry.name === name) existing = entry; });
    if (!existing) {
      entries.push({ name: name, action: "add", changes: [] });
    } else {
      var changes = importDiffRouterFields(existing, router);
      entries.push({ name: name, action: changes.length ? "update" : "keep", changes: changes });
    }
  });
  current.forEach(function (router) {
    var name = router && typeof router.name === "string" ? router.name : "";
    if (!name) return;
    var covered = incoming.some(function (entry) { return entry && entry.name === name; });
    if (!covered) entries.push({ name: name, action: "keep", changes: [] });
  });
  return { mode: "profile", entries: entries };
}

/** Valor de un campo del diff listo para pintar (nunca undefined ni null crudo). */
function importDiffFormatValue(value) {
  if (value === null || value === undefined || value === "") return L("(sin valor)", "(empty)");
  return String(value);
}

/** Línea de texto de un cambio individual, con etiquetas ES/EN. */
function importDiffDescribeChange(change) {
  var labels = {
    displayName: L("título visible", "display title"),
    description: L("descripción", "description"),
    switching: L("modo de cambio", "switching mode"),
    priority: L("prioridad", "priority"),
    models: L("pins", "pins"),
    effort: L("esfuerzo", "effort"),
    when: "when",
    guidance: "guidance",
    enforcement: L("exigencia", "enforcement")
  };
  if (change.kind === "route-added") {
    return "+ " + L("ruta «", "route «") + change.route + L("» (pins: ", "» (pins: ") + importDiffFormatValue(change.to) + ")";
  }
  if (change.kind === "route-removed") {
    return "− " + L("ruta «", "route «") + change.route + L("» (pins: ", "» (pins: ") + importDiffFormatValue(change.from) + ")";
  }
  var scope = change.route ? L("ruta «", "route «") + change.route + L("» · ", "» · ") : "";
  return "· " + scope + (labels[change.field] || change.field) + ": " +
    importDiffFormatValue(change.from) + " → " + importDiffFormatValue(change.to);
}

/** Pinta el preview diff dentro del modal de confirmación (solo DOM seguro). */
function renderImportDiffPreview(diff, host) {
  if (!host || !diff || !Array.isArray(diff.entries)) return;
  host.append(el("h4", { className: "tiny", textContent: L("Preview de cambios", "Change preview") }));
  if (!diff.entries.some(function (entry) { return entry.action !== "keep"; })) {
    host.append(el("p", {
      className: "sub",
      textContent: L(
        "Todo coincide con el estado actual: el import no cambiará ningún router.",
        "Everything matches the current state: the import will not change any router.")
    }));
  }
  diff.entries.forEach(function (entry) {
    var lines = el("div", { style: { marginTop: "6px" } });
    if (entry.action === "add") {
      lines.append(el("div", { className: "mono tiny", textContent: "＋ " + L("crear router «", "create router «") + entry.name + "»" }));
    } else if (entry.action === "update") {
      lines.append(el("div", { className: "mono tiny", textContent: "～ " + L("actualizar router «", "update router «") + entry.name + "»" }));
      entry.changes.forEach(function (change) {
        lines.append(el("div", { className: "mono tiny muted", textContent: importDiffDescribeChange(change) }));
      });
    } else {
      lines.append(el("div", {
        className: "mono tiny muted",
        textContent: "· " + L("router «", "router «") + entry.name + L("» sin cambios (se conserva)", "» unchanged (kept)")
      }));
    }
    host.append(lines);
  });
  // Issue #767: el resumen del preview también se anuncia en la región
  // aria-live (#749): al abrir el modal, quien usa un lector de pantalla oye
  // cuántos routers se crearán/actualizarán/conservarán sin recorrer el DOM.
  // Compartido por los tres modales de importación (router suelto, perfil y
  // lote). Guardado en try/catch porque los sandboxes unitarios evalúan este
  // fragmento sin el fragmento de modal (announceStatus quedaría sin definir).
  try {
    var summary = { add: 0, update: 0, keep: 0 };
    diff.entries.forEach(function (entry) {
      if (entry.action === "add") summary.add += 1;
      else if (entry.action === "update") summary.update += 1;
      else if (entry.action === "keep") summary.keep += 1;
    });
    announceStatus(L(
      "Preview del import: " + summary.add + " por crear, " + summary.update + " por actualizar, " +
      summary.keep + " sin cambios.",
      "Import preview: " + summary.add + " to create, " + summary.update + " to update, " +
      summary.keep + " unchanged."));
  } catch (_) {}
}

function confirmImportProfile(profile) {
  var chrome = modalChrome(L("Importar perfil", "Import profile"), " rev-modal");
  var modal = chrome.modal;
  modal.append(el("p", {
    className: "rev-warn",
    textContent: L(
      "Importar este perfil reemplazará el enrutado actual y los routers guardados. El servidor valida el perfil antes de escribir y «Deshacer» restaura los routers en un solo paso. ¿Continuar?",
      "Importing this profile will replace the current routing and the saved routers. The server validates the profile before writing and \"Undo\" restores the routers in a single step. Continue?")
  }));
  // Issue #747: el preview diff se pinta antes del botón de confirmar; el
  // import solo se aplica si el usuario pulsa «Importar y reemplazar».
  var diffHost = el("div", {});
  modal.append(diffHost);
  renderImportDiffPreview(computeImportProfileDiff(profile, routers), diffHost);
  var actions = el("div", { className: "rev-actions" });
  actions.append(el("button", { type: "button", textContent: L("Cancelar", "Cancel"), onclick: chrome.detach }));
  var go = el("button", { type: "button", className: "danger", textContent: L("Importar y reemplazar", "Import and replace") });
  go.onclick = function () { go.disabled = true; chrome.detach(); return applyImportProfile(profile); };
  actions.append(go);
  modal.append(actions);
  try { go.focus(); } catch (_) {}
}

async function applyImportProfile(profile) {
  setRoutersStatus(L("Importando perfil…", "Importing profile…"));
  try {
    var payload = await post("/routers/import", Object.assign({}, profile, { baseRevision: routingRevision }));
    // El import reemplaza el enrutado completo: la pestaña pasa a reflejar lo
    // que el servidor acaba de escribir, igual que tras un apply (issue #119).
    state = JSON.parse(JSON.stringify(payload.routing));
    savedRouting = JSON.parse(JSON.stringify(state));
    dirty = false;
    routingRevision = payload.revision || routingRevision;
    routerEditorDraft = null;
    var refreshWarning = await refreshRoutersFromServer();
    renderAll();
    setRoutersStatus(
      L("Perfil importado: enrutado y routers reemplazados. Quedan ", "Profile imported: routing and routers replaced. ") +
        payload.undos + L(" deshacer(es) de routers disponibles.", " routers undo(s) available.") + refreshWarning,
      refreshWarning ? "warn" : "ok"
    );
  } catch (error) {
    if (error.status === 412) {
      setRoutersStatus(error.serverError || L("Otra escritura cambió el enrutado antes que tú; recarga y reintenta.", "Another write changed the routing before you; reload and retry."), "err");
      return;
    }
    setRoutersStatus(L("No se pudo importar el perfil: ", "Could not import the profile: ") + friendlyError(error), "err");
  }
}

// Issue #736: export/import de un router suelto. El export descarga solo ese
// router (whitelist estricta, sin secretos); el import pasa por un modal de
// confirmación y el servidor valida el perfil antes de escribir — el router
// queda revertible en un solo paso de «Deshacer» y routing.json no se toca.
async function doExportRouter(name) {
  try {
    var response = await fetchWithTimeout("/routers/export-router?name=" + encodeURIComponent(name));
    var payload = null;
    try { payload = await response.json(); } catch (_) {}
    if (!response.ok) {
      var error = new Error(payload && payload.error ? payload.error : "HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
    var blob = new Blob([JSON.stringify(payload, null, 2) + "\n"], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "router-" + name + ".json";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setRoutersStatus(L("Router exportado a «router-", "Router exported to «router-") + name + L(".json» (sin secretos).", ".json» (no secrets)."), "ok");
  } catch (error) {
    setRoutersStatus(L("No se pudo exportar el router: ", "Could not export the router: ") + friendlyError(error), "err");
  }
}

function confirmImportRouterProfile(profile) {
  var routerName = profile && profile.router && typeof profile.router.name === "string" ? profile.router.name : "";
  var chrome = modalChrome(L("Importar router", "Import router"), " rev-modal");
  var modal = chrome.modal;
  modal.append(el("p", {
    className: "rev-warn",
    textContent: L(
      "Importar este perfil añade o reemplaza solo el router «",
      "Importing this profile adds or replaces only the router «") +
      routerName + L("». El enrutado actual no se toca y «Deshacer» revierte el cambio en un solo paso. ¿Continuar?",
      "». The current routing is untouched and \"Undo\" reverts the change in a single step. Continue?")
  }));
  // Issue #747: preview diff del router único contra la lista actual antes
  // de confirmar; la escritura solo ocurre con «Importar router».
  var routerDiffHost = el("div", {});
  modal.append(routerDiffHost);
  renderImportDiffPreview(computeImportRouterDiff(profile, routers), routerDiffHost);
  var actions = el("div", { className: "rev-actions" });
  actions.append(el("button", { type: "button", textContent: L("Cancelar", "Cancel"), onclick: chrome.detach }));
  var go = el("button", { type: "button", className: "danger", textContent: L("Importar router", "Import router") });
  go.onclick = function () { go.disabled = true; chrome.detach(); return applyImportRouterProfile(profile); };
  actions.append(go);
  modal.append(actions);
  try { go.focus(); } catch (_) {}
}

async function applyImportRouterProfile(profile) {
  setRoutersStatus(L("Importando router…", "Importing router…"));
  try {
    var payload = await post("/routers/import-router", Object.assign({}, profile, { baseRevision: routersRevision }));
    // La respuesta de /routers/import-router trae la revisión nueva de routers/:
    // es fiable, así que no depende del refresco posterior para acertarla.
    if (payload && typeof payload.revision === "string" && payload.revision) routersRevision = payload.revision;
    rememberRoutersUndos(payload);
    routerEditorDraft = null;
    var refreshWarning = await refreshRoutersFromServer();
    renderAll();
    setRoutersStatus(
      L("Router importado. Quedan ", "Router imported. ") +
        payload.undos + L(" deshacer(es) de routers disponibles.", " routers undo(s) available.") + refreshWarning,
      refreshWarning ? "warn" : "ok"
    );
  } catch (error) {
    if (error.status === 412 && error.payload) {
      adoptRoutersConflict(error.payload);
      setRoutersStatus(error.payload.error || L("Otra escritura cambió los routers antes que tú; recarga y reintenta.", "Another write changed the routers before you; reload and retry."), "err");
      return;
    }
    setRoutersStatus(L("No se pudo importar el router: ", "Could not import the router: ") + friendlyError(error), "err");
  }
}

// Issue #750: export/import en lote de routers con selección. El export pide al
// servidor los routers seleccionados (GET /routers/export-bulk?name=…) y descarga
// el documento bulk portable (whitelist estricta, sin secretos); el import pasa
// por un modal de confirmación y el servidor valida TODOS los items antes de
// escribir — si alguno falla, el 400 trae items con el código por ítem y nada
// se escribe. Escrito en lote, cada router queda revertible en «Deshacer».

/**
 * Descarga el documento bulk de los nombres dados y lanza un Error con el
 * payload del servidor cuando la respuesta no es ok. Separado de
 * doExportBulkRouters() para que los tests de flujo (vm sin DOM de descarga)
 * puedan verificar el contrato HTTP sin disparar el download.
 */
async function loadBulkExport(names) {
  var query = names.map(function (name) { return "name=" + encodeURIComponent(name); }).join("&");
  var response = await fetchWithTimeout("/routers/export-bulk?" + query);
  var payload = null;
  try { payload = await response.json(); } catch (_) {}
  if (!response.ok) {
    var error = new Error(payload && payload.error ? payload.error : "HTTP " + response.status);
    error.status = response.status;
    if (payload && typeof payload.code === "string") error.code = payload.code;
    throw error;
  }
  return payload;
}

async function doExportBulkRouters() {
  var names = selectedRouterNames();
  if (!names.length) {
    setRoutersStatus(L("Selecciona al menos un router para exportar.", "Select at least one router to export."), "warn");
    return;
  }
  try {
    var profile = await loadBulkExport(names);
    var blob = new Blob([JSON.stringify(profile, null, 2) + "\n"], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "routers-bulk-" + names.length + ".json";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setRoutersStatus(
      L(names.length + " router(s) exportados a «routers-bulk-", names.length + " router(s) exported to «routers-bulk-") +
      names.length + L(".json» (sin secretos).", ".json» (no secrets)."), "ok");
  } catch (error) {
    setRoutersStatus(L("No se pudo exportar la selección: ", "Could not export the selection: ") + friendlyError(error), "err");
  }
}

function doImportBulkProfileFile() {
  var input = document.createElement("input");
  input.type = "file";
  input.accept = ".json,application/json";
  input.onchange = function () {
    var file = input.files && input.files[0];
    if (!file) return;
    file.text().then(function (raw) {
      var profile;
      try {
        profile = JSON.parse(raw);
      } catch (_) {
        setRoutersStatus(L("El fichero no contiene un JSON válido.", "The file does not contain valid JSON."), "err");
        return;
      }
      if (!profile || profile.format !== "copilot-model-router-bulk-router-profile") {
        setRoutersStatus(L("El fichero no es un perfil bulk de routers válido.", "The file is not a valid bulk routers profile."), "err");
        return;
      }
      confirmImportBulkProfile(profile);
    }).catch(function () {
      setRoutersStatus(L("No se pudo leer el fichero.", "Could not read the file."), "err");
    });
  };
  input.click();
}

function confirmImportBulkProfile(profile) {
  var incoming = Array.isArray(profile && profile.routers) ? profile.routers : [];
  var names = incoming.map(function (entry) {
    return entry && typeof entry.name === "string" ? entry.name : "?";
  });
  var chrome = modalChrome(L("Importar lote de routers", "Import bulk routers"), " rev-modal");
  var modal = chrome.modal;
  modal.append(el("p", {
    className: "rev-warn",
    textContent: L(
      "Importar este perfil añade o reemplaza " + incoming.length + " router(s): ",
      "Importing this profile adds or replaces " + incoming.length + " router(s): ") +
      names.join(", ") + L(". El enrutado actual no se toca y el servidor valida todos los routers antes de escribir. ¿Continuar?",
        ". The current routing is untouched and the server validates every router before writing. Continue?")
  }));
  // Issue #765: el modal bulk reutiliza el preview diff de #747 por ítem
  // (crear/actualizar/conservar con el detalle de campos) contra la lista
  // actual de routers; nada se escribe hasta pulsar «Importar lote».
  var diffHost = el("div", {});
  modal.append(diffHost);
  renderImportDiffPreview(computeImportProfileDiff(profile, routers), diffHost);
  var actions = el("div", { className: "rev-actions" });
  actions.append(el("button", { type: "button", textContent: L("Cancelar", "Cancel"), onclick: chrome.detach }));
  var go = el("button", { type: "button", className: "danger", textContent: L("Importar lote", "Import bulk") });
  go.onclick = function () { go.disabled = true; chrome.detach(); return applyImportBulkProfile(profile); };
  actions.append(go);
  modal.append(actions);
  try { go.focus(); } catch (_) {}
}

async function applyImportBulkProfile(profile) {
  setRoutersStatus(L("Importando lote de routers…", "Importing bulk routers…"));
  try {
    var payload = await post("/routers/import-bulk", Object.assign({}, profile, { baseRevision: routersRevision }));
    // La respuesta trae la revisión nueva de routers/ tras la última escritura.
    if (payload && typeof payload.revision === "string" && payload.revision) routersRevision = payload.revision;
    rememberRoutersUndos(payload);
    bulkSelection = Object.create(null);
    routerEditorDraft = null;
    var refreshWarning = await refreshRoutersFromServer();
    renderAll();
    setRoutersStatus(
      L(payload.imported + " router(s) importados. Quedan ", "Imported ") + payload.imported +
      L(" router(s). ") + payload.undos + L(" deshacer(es) de routers disponibles.", " routers undo(s) available.") + refreshWarning,
      refreshWarning ? "warn" : "ok"
    );
  } catch (error) {
    if (error.status === 412 && error.payload) {
      adoptRoutersConflict(error.payload);
      setRoutersStatus(error.payload.error || L("Otra escritura cambió los routers antes que tú; recarga y reintenta.", "Another write changed the routers before you; reload and retry."), "err");
      return;
    }
    // Issue #750: un 400 de validación por ítem reporta uno a uno los routers
    // fallidos con su código estable traducido; nada se escribió.
    var items = error && error.payload && Array.isArray(error.payload.items) ? error.payload.items : [];
    var badItems = items.filter(function (item) { return item && item.ok === false; });
    if (badItems.length) {
      var report = badItems.map(function (item) {
        var label = item.name ? "«" + item.name + "»" : L("ítem " + item.index, "item " + item.index);
        var detail = errorCodeDetail(item.code);
        return label + (detail ? " — " + detail : "");
      }).join("; ");
      setRoutersStatus(L("Importación cancelada; routers con errores: ", "Import cancelled; routers with errors: ") + report, "err");
      return;
    }
    setRoutersStatus(L("No se pudo importar el lote: ", "Could not import the bulk profile: ") + friendlyError(error), "err");
  }
}

function wireRoutersTab() {
  var undo = document.getElementById("routersUndo");
  if (undo && !undo.dataset.wired) {
    undo.dataset.wired = "1";
    undo.addEventListener("click", function () { doUndoRouters(); });
  }
  var exportBtn = document.getElementById("routersExport");
  if (exportBtn && !exportBtn.dataset.wired) {
    exportBtn.dataset.wired = "1";
    exportBtn.addEventListener("click", function () { doExportProfile(); });
  }
  var importBtn = document.getElementById("routersImport");
  if (importBtn && !importBtn.dataset.wired) {
    importBtn.dataset.wired = "1";
    importBtn.addEventListener("click", function () { doImportProfile(); });
  }
  // Issue #915: «Historial» panel buttons. Refresh is on-demand (the panel is
  // NOT fetched at boot); restore asks for confirmation first. Since issue
  // #920 the handlers live in the on-demand history chunk (/panels/history.js),
  // so ensurePanelChunk() loads it first and runs the callback once it lands.
  var historyRefresh = document.getElementById("routerHistoryRefresh");
  if (historyRefresh && !historyRefresh.dataset.wired) {
    historyRefresh.dataset.wired = "1";
    historyRefresh.addEventListener("click", function () { ensurePanelChunk("history", loadRouterHistory); });
  }
  var historyRestore = document.getElementById("routerHistoryRestore");
  if (historyRestore && !historyRestore.dataset.wired) {
    historyRestore.dataset.wired = "1";
    historyRestore.addEventListener("click", function () { ensurePanelChunk("history", restoreHistorySnapshot); });
  }
  // Issue #994: búsqueda (debounce ~120 ms, mismo patrón que el buscador del
  // catálogo #769) y filtro por proveedor del panel Routers. Los controles
  // viven fuera de #routersList, así que no pierden foco ni valor en cada
  // repintado de la lista.
  var search = document.getElementById("routersSearch");
  if (search && !search.dataset.wired) {
    search.dataset.wired = "1";
    search.addEventListener("input", function (event) {
      var value = event.target.value;
      if (routersSearchTimer !== null) clearTimeout(routersSearchTimer);
      routersSearchTimer = setTimeout(function () {
        routersSearchTimer = null;
        routersFilters.search = value;
        renderRouters();
      }, ROUTERS_SEARCH_DEBOUNCE_MS);
    });
    // El placeholder es un atributo estático: se fija en el idioma activo y se
    // registra en langRefreshers para que el toggle ES/EN lo actualice
    // (mismo patrón que catalogSearch en client-actions). Guardado con
    // typeof porque los sandboxes unitarios evalúan este fragmento sin core.
    var refreshSearchPlaceholder = function () {
      var input = document.getElementById("routersSearch");
      if (input) input.placeholder = L("Buscar por nombre, título, descripción o modelo…", "Search by name, title, description, or model…");
    };
    refreshSearchPlaceholder();
    if (typeof langRefreshers !== "undefined") langRefreshers.push(refreshSearchPlaceholder);
  }
  var providerFilter = document.getElementById("routersProviderFilter");
  if (providerFilter && !providerFilter.dataset.wired) {
    providerFilter.dataset.wired = "1";
    providerFilter.addEventListener("change", function (event) {
      routersFilters.provider = event.target.value || "all";
      renderRouters();
    });
  }
}

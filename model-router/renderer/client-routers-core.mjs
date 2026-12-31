// Routers core logic (split out of client-routers.mjs, issue #470):
// status pill, undo-stack bookkeeping, the routers list rendering and
// the apply / delete / undo / refresh operations that talk to the
// loopback server.  client-routers.mjs re-joins this fragment with its
// list header and editor UI so CLIENT_ROUTERS stays byte-identical.
//
// Issue #522: the no-innerHTML discipline used throughout this module (and the
// rest of the renderer) is enforced by the `no-restricted-syntax` rule for
// model-router/renderer/** in eslint.config.mjs; see also
// model-router/test/renderer-no-innerhtml.test.mjs.
export const CLIENT_ROUTERS_CORE = String.raw`// Issue #750: selección en lote para exportar/importar varios routers. El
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

`;

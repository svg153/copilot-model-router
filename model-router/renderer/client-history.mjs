// Issue #920: on-demand «Historial» panel chunk, split out of the eager
// inline entry (the render functions lived in renderer/client-routing.mjs and
// the data loaders in renderer/client-actions.mjs). The loopback server
// serves this string at /panels/history.js and the eager loader injects it
// the first time the Routers tab activates, so the history bucket no longer
// fattens first paint. Same pattern as the other client sections: plain
// function declarations in the shared script scope, strings only, missing
// data as «n/a», rows via clear()/el()/textContent — never innerHTML.
//
// Depends on eager/chunk-mate globals that must exist before the chunk lands:
// routerHistory, routers, routersRevision, routersUndos, routerEditorDraft,
// ROUTER_TOKEN, renderAll, clear, el, L, modalChrome, post, errorCodeDetail,
// friendlyError, rememberRoutersUndos, adoptRoutersConflict, loadRouterHealth.
export const CLIENT_HISTORY = String.raw`/**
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
    // Issue #938 (a11y wave 2): rol y nombre accesibles explícitos. El CSS
    // quita las viñetas y algunos lectores entonces dejan de anunciar el <ul>
    // como lista; el aria-label describe qué se está listando.
    host.setAttribute("role", "list");
    host.setAttribute("aria-label", L("Entradas del historial de routers", "Router history entries"));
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

/**
 * Issue #915: pulls the «Historial» panel data from GET /routers/history
 * (token-guarded with the BOOT router token). On-demand only («Actualizar
 * historial» + after every restore); never from the routerDecide hot path.
 * Any failure degrades to the panel's empty state instead of breaking the
 * canvas.
 */
async function loadRouterHistory() {
  try {
    var response = await fetch("/routers/history", { headers: { "X-Router-Token": ROUTER_TOKEN } });
    routerHistory = response.ok ? await response.json() : null;
  } catch (_) {
    routerHistory = null;
  }
  renderRouterHistory();
}

/**
 * Issue #915: confirmation modal for the restore button — same chrome as the
 * bulk-import confirmation (#765): nothing is written until «Restaurar» is
 * pressed. The restore itself posts the rendered baseRevision; a 412 means
 * another window saved in between, so the server's listing is adopted and the
 * conflict is shown instead of clobbering the newer state.
 */
function restoreHistorySnapshot() {
  var chrome = modalChrome(L("Restaurar el último snapshot de routers", "Restore the last routers snapshot"), " rev-modal");
  var modal = chrome.modal;
  modal.append(el("p", {
    className: "rev-warn",
    textContent: L(
      "Esto revuelve la pila de snapshots: los routers vuelven al estado guardado justo antes del último cambio y ese nivel se retira. Si otra ventana guardó entre medias, el servidor responde un conflicto 412 con el listado actual y no se escribe nada. ¿Continuar?",
      "This walks the snapshot stack: routers go back to the state saved right before the last change and that level is popped. If another window saved in between, the server answers a 412 conflict with the current listing and nothing is written. Continue?")
  }));
  var actions = el("div", { className: "rev-actions" });
  actions.append(el("button", { type: "button", textContent: L("Cancelar", "Cancel"), onclick: chrome.detach }));
  var go = el("button", { type: "button", className: "danger", textContent: L("Restaurar", "Restore") });
  go.onclick = function () { go.disabled = true; chrome.detach(); return doRestoreHistory(); };
  actions.append(go);
  modal.append(actions);
  try { go.focus(); } catch (_) {}
}

async function doRestoreHistory() {
  var statusNode = document.getElementById("routerHistoryStatus");
  if (statusNode) {
    statusNode.textContent = L("Restaurando el último snapshot…", "Restoring the last snapshot…");
    statusNode.dataset.tone = "";
  }
  try {
    var payload = await post("/routers/history/restore", { baseRevision: routersRevision });
    routers = Array.isArray(payload.routers) ? payload.routers : routers;
    routersRevision = payload.revision || routersRevision;
    rememberRoutersUndos(payload);
    routerEditorDraft = null;
    renderAll();
    await loadRouterHistory();
    if (statusNode) {
      statusNode.textContent = L("Snapshot restaurado: los routers vuelven al estado guardado justo antes del último cambio. Quedan ",
        "Snapshot restored: routers are back to the state saved right before the last change. ") +
        routersUndos + L(" deshacer(es) disponibles.", " undo(s) available.");
      statusNode.dataset.tone = "ok";
    }
  } catch (error) {
    if (error.status === 412 && error.payload) {
      adoptRoutersConflict(error.payload);
      await loadRouterHistory();
      if (statusNode) {
        statusNode.textContent = error.payload.error || L("Otra escritura cambió los routers antes que tú; recarga y reintenta.", "Another write changed the routers before you; reload and retry.");
        statusNode.dataset.tone = "err";
      }
      return;
    }
    await loadRouterHistory();
    if (statusNode) {
      var detail = error && error.payload && error.payload.code ? errorCodeDetail(error.payload.code) : "";
      statusNode.textContent = L("No se pudo restaurar: ", "Could not restore: ") + friendlyError(error) + (detail ? " — " + detail : "");
      statusNode.dataset.tone = "err";
    }
  }
}
`;

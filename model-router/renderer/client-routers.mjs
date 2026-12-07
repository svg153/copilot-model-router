// Client section "routers tab" (issue #68).
// Issue #470: the routing core lives in client-routers-core.mjs; this
// module keeps the list header and the router editor UI and re-joins
// the fragments so CLIENT_ROUTERS stays byte-identical to the golden pin.
import { CLIENT_ROUTERS_CORE } from "./client-routers-core.mjs";

const CLIENT_ROUTERS_LIST = String.raw`// --- routers tab ------------------------------------------------------------

var routerEditorDraft = null;

`;
const CLIENT_ROUTERS_EDITOR = String.raw`function blankRouterRoute() {
  return { name: "", models: "", effort: "", when: "", guidance: "", enforcement: "preferred" };
}

function cloneRouterForEditor(router) {
  return {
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
}

function renderRouterEditor(router) {
  routerEditorDraft = router ? cloneRouterForEditor(router) : (routerEditorDraft || {
    name: "", displayName: "", description: "", switching: "manual", routes: [blankRouterRoute()]
  });
  var draft = routerEditorDraft;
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
    el("h3", { textContent: router ? L("Editar router", "Edit router") : L("Nuevo router", "New router") }),
    textField("Nombre", "Name", "name")
  ]);
  if (router) {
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
    var row = el("div", { className: "card", style: { marginTop: "8px" } });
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
        onclick: function () { draft.routes.splice(index, 1); renderRouterEditor(router || draft); }
      }));
    }
    routesHost.append(row);
  });
  host.append(routesHost);

  host.append(el("div", { style: { marginTop: "8px", display: "flex", gap: "6px" } }, [
    el("button", {
      className: "mini", textContent: L("+ Añadir ruta", "+ Add route"),
      onclick: function () { draft.routes.push(blankRouterRoute()); renderRouterEditor(router || draft); }
    }),
    el("button", {
      className: "primary", textContent: router ? L("Guardar cambios", "Save changes") : L("Guardar router", "Save router"),
      onclick: function () { doSaveRouter(router ? router.name : null); }
    })
  ]));
}

async function doSaveRouter(originalName) {
  var draft = routerEditorDraft;
  var name = (draft.name || "").trim();
  var doc = { version: 1, name: name, switching: draft.switching === "auto" ? "auto" : "manual" };
  if (draft.displayName && draft.displayName.trim()) doc.displayName = draft.displayName.trim();
  if (draft.description && draft.description.trim()) doc.description = draft.description.trim();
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

function wireRoutersTab() {
  var undo = document.getElementById("routersUndo");
  if (undo && !undo.dataset.wired) {
    undo.dataset.wired = "1";
    undo.addEventListener("click", function () { doUndoRouters(); });
  }
}
`;

export const CLIENT_ROUTERS = CLIENT_ROUTERS_LIST + CLIENT_ROUTERS_CORE + CLIENT_ROUTERS_EDITOR;

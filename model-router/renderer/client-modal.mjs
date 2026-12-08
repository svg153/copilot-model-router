// Client section "modals" (extracted from client-actions.mjs, issue #336).
// Pre-commit review modal and the 412 save-conflict modal: chrome (focus trap,
// Escape/backdrop close), the "antes -> despues" diff rows and their buttons.
// The text below is embedded verbatim in the canvas script, so it must stay a
// single String.raw block with no interpolation.
export const CLIENT_MODAL = String.raw`function pinCount(rows) {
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
// Issue #749: end #749 block`;

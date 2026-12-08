// Issue #749: a11y of the router modals — focus trap (Tab/Shift+Tab cycle over
// every focusable node, focus pulled back when it escapes), focus restore on
// close, and the polite aria-live region announcing save/undo/status results.
// The CLIENT_MODAL source is executed in a node:vm sandbox with toy DOM nodes
// (same pattern the #737 guide-tabs-keyboard-nav tests use for embedded client
// sources), plus the setStatus wiring from core-filter-ui.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CLIENT_MODAL } from "../renderer/client-modal.mjs";
import { CLIENT_ROUTERS } from "../renderer/client-routers.mjs";
import { CORE_FILTER_UI } from "../renderer/core-filter-ui.mjs";

// ---------------------------------------------------------------------------
// Toy DOM
// ---------------------------------------------------------------------------

// Minimal selector matching for the focusables list used by the trap:
// tag names, [href] and [tabindex]:not([tabindex='-1']).
function matchesPart(node, part) {
  if (part === "[href]") return node.getAttribute("href") !== null;
  if (part === "[tabindex]:not([tabindex='-1'])") {
    const value = node.getAttribute("tabindex");
    return value !== null && value !== "-1";
  }
  return node.tagName.toUpperCase() === part.toUpperCase();
}

function makeToyElement(tag, doc) {
  const attrs = {};
  const children = [];
  const writes = [];
  let text = "";
  const node = {
    tagName: tag,
    children,
    dataset: {},
    style: {},
    disabled: false,
    parentNode: null,
    textContentWrites: writes,
    get textContent() { return text; },
    set textContent(v) { writes.push(String(v)); text = String(v); },
    focus() { doc.activeElement = node; },
    setAttribute(name, value) { attrs[name] = String(value); },
    getAttribute(name) { return name in attrs ? attrs[name] : null; },
    append(child) { children.push(child); child.parentNode = node; },
    removeChild(child) {
      const at = children.indexOf(child);
      if (at >= 0) children.splice(at, 1);
      child.parentNode = null;
    },
    contains(other) {
      if (other === node) return true;
      return children.some((child) => child.contains(other));
    },
    querySelectorAll(selector) {
      const parts = selector.split(",").map((s) => s.trim());
      const out = [];
      (function walk(list) {
        list.forEach((child) => {
          if (parts.some((part) => matchesPart(child, part))) out.push(child);
          walk(child.children);
        });
      }(children));
      return out;
    },
    querySelector(selector) {
      assert.equal(selector, ".fb-modal-close");
      return this.querySelectorAll("button").find((n) => n.className === "fb-modal-close") || null;
    },
  };
  return node;
}

function makeToyDocument() {
  const registry = {};
  const listeners = {};
  const doc = {
    activeElement: null,
    listeners,
    createElement(tag) { return makeToyElement(tag, doc); },
    getElementById(id) {
      if (registry[id]) return registry[id];
      // Fall back to a body walk so dynamically appended #id nodes (e.g. the
      // #fbLiveRegion created by announceStatus) resolve like the real DOM.
      let found = null;
      (function walk(list) {
        list.forEach((child) => {
          if (found) return;
          if (child.getAttribute("id") === id) { found = child; return; }
          walk(child.children);
        });
      }(doc.body.children));
      return found;
    },
    registerElement(id, node) { registry[id] = node; },
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type) { delete listeners[type]; },
  };
  doc.body = makeToyElement("body", doc);
  return doc;
}

function makeEl(doc) {
  return function el(tag, props, children) {
    const node = makeToyElement(tag, doc);
    if (props) {
      Object.keys(props).forEach((key) => {
        const value = props[key];
        if (value === undefined || value === null) return;
        if (key === "dataset") { Object.assign(node.dataset, value); return; }
        if (key === "attrs") {
          Object.keys(value).forEach((name) => {
            if (value[name] === undefined || value[name] === null) return;
            node.setAttribute(name, value[name]);
          });
          return;
        }
        node[key] = value;
      });
    }
    if (children) {
      const list = Array.isArray(children) ? children : [children];
      list.forEach((child) => { if (child) node.append(child); });
    }
    return node;
  };
}

function mountModalSandbox() {
  const doc = makeToyDocument();
  const sandbox = {
    document: doc,
    el: makeEl(doc),
    L: (es) => es,
  };
  createContext(sandbox);
  runInContext(CLIENT_MODAL, sandbox);
  return { sandbox, doc };
}

// ---------------------------------------------------------------------------
// Focus trap and focus restore
// ---------------------------------------------------------------------------

test("modalChrome registers a dialog with aria-modal and a keydown trap", () => {
  const { sandbox, doc } = mountModalSandbox();
  const chrome = sandbox.modalChrome("Revisar cambios", " rev-modal");
  assert.equal(chrome.modal.getAttribute("role"), "dialog");
  assert.equal(chrome.modal.getAttribute("aria-modal"), "true");
  assert.equal(chrome.modal.getAttribute("aria-label"), "Revisar cambios");
  assert.equal(typeof doc.listeners.keydown, "function");
  const backdrop = doc.body.children[0];
  assert.equal(backdrop.className, "fb-backdrop");
  assert.equal(backdrop.contains(chrome.modal), true);
});

test("Tab on the last focusable wraps to the first; Shift+Tab wraps back", () => {
  const { sandbox, doc } = mountModalSandbox();
  const chrome = sandbox.modalChrome("T", "");
  const modal = chrome.modal;
  const a = makeToyElement("button", doc);
  const b = makeToyElement("button", doc);
  modal.append(a);
  modal.append(b);
  const focusables = modal.querySelectorAll(
    "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"
  );
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  assert.equal(first.className, "fb-modal-close", "the close button is the first focusable");
  assert.equal(last, b);

  let prevented = false;
  doc.activeElement = last;
  doc.listeners.keydown({ key: "Tab", shiftKey: false, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, first, "Tab from the last wraps to the first");

  prevented = false;
  doc.activeElement = first;
  doc.listeners.keydown({ key: "Tab", shiftKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, last, "Shift+Tab from the first wraps to the last");
});

test("the trap covers inputs/selects/textareas and skips disabled nodes", () => {
  const { sandbox, doc } = mountModalSandbox();
  const chrome = sandbox.modalChrome("T", "");
  const input = makeToyElement("input", doc);
  const select = makeToyElement("select", doc);
  const disabledInput = makeToyElement("input", doc);
  disabledInput.disabled = true;
  chrome.modal.append(input);
  chrome.modal.append(select);
  chrome.modal.append(disabledInput);

  const focusables = chrome.modal
    .querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")
    .filter((n) => !n.disabled);
  assert.ok(focusables.includes(input), "inputs participate in the trap");
  assert.ok(focusables.includes(select), "selects participate in the trap");
  assert.ok(!focusables.includes(disabledInput), "disabled nodes are filtered out");

  // Tab from the last enabled node wraps to the first: the disabled input at
  // the end must not become the target of the wrap.
  doc.activeElement = select;
  doc.listeners.keydown({ key: "Tab", shiftKey: false, preventDefault: () => {} });
  assert.equal(doc.activeElement, focusables[0]);
});

test("Tab pulls focus back inside when it escaped the modal", () => {
  const { sandbox, doc } = mountModalSandbox();
  const chrome = sandbox.modalChrome("T", "");
  const outside = makeToyElement("button", doc);
  const focusables = chrome.modal.querySelectorAll(
    "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"
  ).filter((n) => !n.disabled);
  const first = focusables[0];
  const last = focusables[focusables.length - 1];

  let prevented = false;
  doc.activeElement = outside;
  doc.listeners.keydown({ key: "Tab", shiftKey: false, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, first, "Tab from outside focuses the first focusable");

  prevented = false;
  doc.activeElement = outside;
  doc.listeners.keydown({ key: "Tab", shiftKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, last, "Shift+Tab from outside focuses the last");
});

test("Escape detaches: removes the modal, the listener, and restores focus", () => {
  const { sandbox, doc } = mountModalSandbox();
  const outside = makeToyElement("button", doc);
  doc.activeElement = outside;
  const chrome = sandbox.modalChrome("T", "");
  const backdrop = doc.body.children[0];
  assert.equal(backdrop.className, "fb-backdrop");

  doc.listeners.keydown({ key: "Escape", preventDefault: () => {} });
  assert.equal(doc.listeners.keydown, undefined, "keydown listener removed on detach");
  assert.equal(doc.body.contains(backdrop), false, "backdrop removed from the body");
  assert.equal(doc.activeElement, outside, "focus restored to the previously focused element");

  // Detach is idempotent: a second call must not throw or double-restore.
  chrome.detach();
  assert.equal(doc.activeElement, outside);
});

// ---------------------------------------------------------------------------
// aria-live region
// ---------------------------------------------------------------------------

test("announceStatus creates a polite live region and announces messages", () => {
  const { sandbox, doc } = mountModalSandbox();
  sandbox.announceStatus("Guardado.");
  const region = doc.getElementById("fbLiveRegion");
  assert.ok(region, "the live region is created and registered by id");
  assert.equal(region.getAttribute("aria-live"), "polite");
  assert.equal(region.getAttribute("role"), "status");
  assert.equal(region.className, "fb-live-region");
  assert.equal(doc.body.contains(region), true);
  assert.equal(region.textContent, "Guardado.");
});

test("announceStatus reuses one region and clears before re-announcing", () => {
  const { sandbox, doc } = mountModalSandbox();
  sandbox.announceStatus("Guardado.");
  const region = doc.getElementById("fbLiveRegion");
  sandbox.announceStatus("Guardado.");
  assert.equal(
    doc.body.querySelectorAll("div").filter((n) => n.className === "fb-live-region").length,
    1,
    "the region is created once and reused"
  );
  assert.deepEqual(region.textContentWrites, ["", "Guardado.", "", "Guardado."],
    "each announcement clears the region first so identical messages repeat");
});

test("announceStatus stays silent when the DOM is unavailable", () => {
  const { sandbox } = mountModalSandbox();
  // Break document.body: the guard must swallow the failure instead of throwing.
  sandbox.document = { getElementById: () => null, body: undefined };
  sandbox.announceStatus("Guardado."); // must not throw
  sandbox.announceStatus("");
});

// ---------------------------------------------------------------------------
// setStatus wiring (save/undo/status results reach the live region)
// ---------------------------------------------------------------------------

function mountFilterUiSandbox(withAnnounce) {
  const doc = makeToyDocument();
  const status = makeToyElement("span", doc);
  doc.registerElement("status", status);
  const announced = [];
  const sandbox = {
    document: doc,
    UI_LANG: "es",
    __status: status,
    __announced: announced,
  };
  if (withAnnounce) sandbox.announceStatus = (msg) => announced.push(msg);
  createContext(sandbox);
  runInContext(CORE_FILTER_UI, sandbox);
  return sandbox;
}

test("setStatus mirrors the status text into the live region", () => {
  const sandbox = mountFilterUiSandbox(true);
  sandbox.setStatus("Último cambio deshecho.", "ok");
  assert.deepEqual(sandbox.__announced, ["Último cambio deshecho."]);
  assert.equal(sandbox.__status.textContent, "Último cambio deshecho.");
  sandbox.setStatus("");
  assert.deepEqual(sandbox.__announced, ["Último cambio deshecho.", ""],
    "clearing the status also clears the announcement");
});

test("setStatus does not throw when the announce helper is missing", () => {
  const sandbox = mountFilterUiSandbox(false);
  sandbox.setStatus("Guardado.", "ok");
  assert.equal(sandbox.__status.textContent, "Guardado.");
});

// ---------------------------------------------------------------------------
// Bulk import modal (issue #767): the real CLIENT_MODAL + CLIENT_ROUTERS
// fragments run together in the toy DOM, so the bulk modal is verified
// against the real modalChrome (focus trap, focus restore, aria-live), not a
// stub — plus the setRoutersStatus / preview-summary announcements it now
// mirrors into the live region.
// ---------------------------------------------------------------------------

// Round-trip por JSON: los objetos viven en el contexto `vm` y traen sus
// propios prototipos (convención de import-diff-preview.test.mjs).
function clone(value) { return JSON.parse(JSON.stringify(value)); }

const BULK_KEEP = {
  version: 1,
  name: "bulk-a",
  switching: "manual",
  routes: [{ name: "planning", models: ["custom/think"] }],
};
const BULK_UPDATE = {
  version: 1,
  name: "bulk-a",
  switching: "manual",
  priority: 9,
  routes: [{ name: "planning", models: ["custom/think"] }],
};
const BULK_OTHER = {
  version: 1,
  name: "bulk-c",
  switching: "auto",
  routes: [{ name: "deep", models: ["custom/think"] }],
};
const BULK_ADD = {
  version: 1,
  name: "bulk-b",
  switching: "auto",
  routes: [{ name: "cheap-docs", models: ["custom/flash"] }],
};

const BULK_PROFILE = (routers) => ({
  format: "copilot-model-router-bulk-router-profile",
  version: 1,
  routers: routers.map(clone),
});

function bulkSandboxGlobals(doc) {
  return {
    document: doc,
    el: makeEl(doc),
    L: (es) => es,
    clear: () => null,
    renderAll: () => {},
    friendlyError: (error) => String(error && error.message ? error.message : error),
    UI_LANG: "es",
    effortLevels: ["low", "high"],
    modelPolicies: ["required", "preferred"],
    state: { version: 1, roles: {} },
    savedRouting: { version: 1, roles: {} },
    dirty: false,
    routers: [],
    routersRevision: "rev-1",
    routingRevision: "rev-1",
    routersUndos: 0,
  };
}

/**
 * Monta CLIENT_MODAL + CLIENT_ROUTERS juntos (como en la página real) con el
 * toy DOM: modalChrome, announceStatus y la región live son los reales. El
 * nodo #routersStatus se pre-registra y el elemento enfocado inicial simula
 * el disparador que abrió el modal (para el restore de foco).
 */
function mountBulkModalSandbox({ routers = [] } = {}) {
  const doc = makeToyDocument();
  const statusNode = makeToyElement("span", doc);
  doc.registerElement("routersStatus", statusNode);
  const trigger = makeToyElement("button", doc);
  doc.activeElement = trigger;
  const sandbox = bulkSandboxGlobals(doc);
  sandbox.routers = routers.map(clone);
  createContext(sandbox);
  runInContext(CLIENT_MODAL, sandbox);
  runInContext(CLIENT_ROUTERS, sandbox);
  return { sandbox, doc, statusNode, trigger };
}

/** Texto visible de un subárbol (textContent propio + hijos), línea a línea. */
function collectText(node, out = []) {
  if (typeof node.textContent === "string" && node.textContent) out.push(node.textContent);
  (node.children || []).forEach((child) => collectText(child, out));
  return out;
}

test("el modal bulk registra el diálogo y pinta el preview diff heredado (#767)", () => {
  const { sandbox, doc } = mountBulkModalSandbox({ routers: [clone(BULK_KEEP)] });
  sandbox.confirmImportBulkProfile(BULK_PROFILE([BULK_KEEP, BULK_ADD]));
  const backdrop = doc.body.children[0];
  const modal = backdrop.children[0];
  assert.equal(backdrop.className, "fb-backdrop");
  assert.equal(modal.getAttribute("role"), "dialog");
  assert.equal(modal.getAttribute("aria-modal"), "true");
  assert.equal(modal.getAttribute("aria-label"), "Importar lote de routers");
  const text = collectText(modal).join("\n");
  assert.match(text, /Preview de cambios/);
  assert.match(text, /crear router «bulk-b»/, "el router nuevo se marca «add»");
  assert.match(text, /router «bulk-a» sin cambios \(se conserva\)/, "el router idéntico se marca «keep»");
});

test("Tab/Shift+Tab ciclan dentro del modal bulk y el foco inicial es «Importar lote» (#767)", () => {
  const { sandbox, doc } = mountBulkModalSandbox();
  sandbox.confirmImportBulkProfile(BULK_PROFILE([BULK_ADD]));
  const modal = doc.body.children[0].children[0];
  const focusables = modal
    .querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")
    .filter((n) => !n.disabled);
  assert.equal(focusables.length, 3, "cerrar ✕, Cancelar e Importar lote: el preview no añade focusables");
  const close = focusables[0];
  const cancel = focusables[1];
  const go = focusables[2];
  assert.equal(close.className, "fb-modal-close");
  assert.equal(cancel.textContent, "Cancelar");
  assert.equal(go.textContent, "Importar lote");
  assert.equal(doc.activeElement, go, "el foco inicial es el botón de confirmar");

  let prevented = false;
  doc.activeElement = go;
  doc.listeners.keydown({ key: "Tab", shiftKey: false, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, close, "Tab desde «Importar lote» vuelve al botón cerrar");

  prevented = false;
  doc.activeElement = close;
  doc.listeners.keydown({ key: "Tab", shiftKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(doc.activeElement, go, "Shift+Tab desde cerrar vuelve a «Importar lote»");

  prevented = false;
  doc.activeElement = cancel;
  doc.listeners.keydown({ key: "Tab", shiftKey: false, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false, "Tab desde «Cancelar» (focusable intermedio) no se previene");
});

test("Escape cierra el modal bulk y devuelve el foco al disparador (#767)", () => {
  const { sandbox, doc, trigger } = mountBulkModalSandbox();
  sandbox.confirmImportBulkProfile(BULK_PROFILE([BULK_ADD]));
  const backdrop = doc.body.children[0];
  doc.listeners.keydown({ key: "Escape", preventDefault: () => {} });
  assert.equal(doc.listeners.keydown, undefined, "el listener de keydown se retira al cerrar");
  assert.equal(doc.body.contains(backdrop), false, "el backdrop sale del body");
  assert.equal(doc.activeElement, trigger, "el foco vuelve al disparador que abrió el modal");
});

test("abrir el modal bulk anuncia el resumen del preview en la región aria-live (#767)", () => {
  const { sandbox, doc } = mountBulkModalSandbox({ routers: [clone(BULK_KEEP), clone(BULK_OTHER)] });
  sandbox.confirmImportBulkProfile(BULK_PROFILE([BULK_UPDATE, BULK_ADD]));
  const region = doc.getElementById("fbLiveRegion");
  assert.ok(region, "la región aria-live se crea al abrir el modal");
  assert.equal(region.getAttribute("aria-live"), "polite");
  assert.equal(region.getAttribute("role"), "status");
  assert.equal(region.textContent, "Preview del import: 1 por crear, 1 por actualizar, 1 sin cambios.");
});

test("setRoutersStatus refleja el estado de routers en la región aria-live (#767)", () => {
  const { sandbox, doc, statusNode } = mountBulkModalSandbox();
  sandbox.setRoutersStatus("Importando lote de routers…");
  assert.equal(statusNode.textContent, "Importando lote de routers…");
  const region = doc.getElementById("fbLiveRegion");
  assert.ok(region, "la región live se crea con el primer anuncio");
  assert.equal(region.textContent, "Importando lote de routers…");
  sandbox.setRoutersStatus("2 router(s) importados. Quedan 2 router(s). 1 deshacer(es) de routers disponibles.", "ok");
  assert.equal(statusNode.dataset.tone, "ok");
  assert.equal(region.textContent, "2 router(s) importados. Quedan 2 router(s). 1 deshacer(es) de routers disponibles.");
  sandbox.setRoutersStatus("");
  assert.equal(region.textContent, "", "limpiar el estado también limpia el anuncio");
});

test("setRoutersStatus y el preview del import no fallan sin el fragmento de modal (#767)", () => {
  const doc = makeToyDocument();
  const statusNode = makeToyElement("span", doc);
  doc.registerElement("routersStatus", statusNode);
  const sandbox = bulkSandboxGlobals(doc);
  createContext(sandbox);
  runInContext(CLIENT_ROUTERS, sandbox); // sin CLIENT_MODAL: announceStatus no existe
  sandbox.setRoutersStatus("Guardado.", "ok"); // el guard silencio en vez de lanzar
  assert.equal(statusNode.textContent, "Guardado.");
  const host = makeToyElement("div", doc);
  sandbox.renderImportDiffPreview(
    { mode: "profile", entries: [{ name: "x", action: "add", changes: [] }] },
    host
  );
  assert.match(collectText(host).join("\n"), /crear router «x»/);
  assert.equal(doc.getElementById("fbLiveRegion"), null, "sin región live: el guard silencio en vez de lanzar");
});

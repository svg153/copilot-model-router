// DOM-helper fragment of client-core.mjs "core" section (issue #448): element builders and tree helpers.
// It is concatenated verbatim by client-core.mjs so the golden-pinned
// CLIENT_CORE bytes stay identical.
export const CORE_DOM = String.raw`// The extension hands over { providers: [...] }; accept either that envelope or
// a bare array so the panel keeps working if the shape is ever flattened.
function catalogGroups(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.providers)) return value.providers;
  return [];
}

function el(tag, props, children) {
  var node = document.createElement(tag);
  if (props) {
    Object.keys(props).forEach(function (key) {
      var value = props[key];
      if (value === undefined || value === null) return;
      if (key === "dataset") { Object.assign(node.dataset, value); return; }
      if (key === "attrs") {
        Object.keys(value).forEach(function (name) {
          if (value[name] === undefined || value[name] === null) return;
          node.setAttribute(name, String(value[name]));
        });
        return;
      }
      if (key === "style" && typeof value === "object") { Object.assign(node.style, value); return; }
      if (key === "text") { node.textContent = value; return; }
      node[key] = value;
    });
  }
  appendAll(node, children);
  return node;
}

function svgEl(tag, attrs, children) {
  var node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    Object.keys(attrs).forEach(function (key) {
      var value = attrs[key];
      if (value === undefined || value === null) return;
      node.setAttribute(key, String(value));
    });
  }
  appendAll(node, children);
  return node;
}

function svgText(tag, attrs, text) {
  var node = svgEl(tag, attrs);
  node.textContent = text;
  return node;
}

function appendAll(node, children) {
  if (!children) return;
  var list = Array.isArray(children) ? children : [children];
  list.forEach(function (child) {
    if (child === null || child === undefined || child === false) return;
    node.append(child);
  });
}

function clear(id) {
  var node = document.getElementById(id);
  if (node) node.replaceChildren();
  return node;
}

// Issue #820: timeout local (15 s) para los fetch del canvas. Con un servidor
// colgado la UI esperaba sin feedback; ahora la petición se aborta y friendlyError
// traduce el código propio "client-timeout" a un mensaje curado distinguible del
// 408 del servidor. El temporizador se limpia siempre para no dejar timers vivos.
var FETCH_TIMEOUT_MS = 15000;

function fetchWithTimeout(path, options) {
  var controller = new AbortController();
  var opts = Object.assign({}, options || {}, { signal: controller.signal });
  var timer = setTimeout(function () { controller.abort(); }, FETCH_TIMEOUT_MS);
  return fetch(path, opts)
    .finally(function () { clearTimeout(timer); })
    .catch(function (error) {
      if (controller.signal.aborted) {
        var timeout = new Error("client-timeout");
        timeout.code = "client-timeout";
        throw timeout;
      }
      throw error;
    });
}

`;

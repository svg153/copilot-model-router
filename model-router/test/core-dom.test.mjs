// Unit tests for the pure logic shipped in model-router/renderer/core-dom.mjs
// (issue #587). The module exports the CORE_DOM source fragment that
// client-core.mjs concatenates verbatim into the browser bundle; these tests
// evaluate that exact source in a node:vm sandbox with minimal DOM stubs and
// pin catalogGroups, element builders (el, svgEl, svgText), appendAll and clear.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { CORE_DOM } from "../renderer/core-dom.mjs";

// ---------------------------------------------------------------------------
// Minimal DOM stubs — enough to exercise the fragment's logic without a browser
// ---------------------------------------------------------------------------

function makeElement(tag) {
  const attrs = {};
  const dataset = {};
  const style = {};
  const children = [];
  const node = {
    tagName: tag,
    textContent: "",
    className: "",
    type: "",
    dataset,
    style,
    children,
    classList: {
      _classes: new Set(),
      add(name) { node.classList._classes.add(name); node.className = [...node.classList._classes].join(" "); },
      remove(name) { node.classList._classes.delete(name); node.className = [...node.classList._classes].join(" "); },
      contains(name) { return node.classList._classes.has(name); },
    },
    setAttribute(name, value) { attrs[name] = value; node[`attr_${name}`] = value; },
    getAttribute(name) { return attrs[name] ?? null; },
    append(child) { children.push(child); },
    replaceChildren() { children.length = 0; node.textContent = ""; },
    _attrs: attrs,
  };
  return node;
}

function makeDocument() {
  const registry = {};
  return {
    createElement(tag) { return makeElement(tag); },
    createElementNS(ns, tag) {
      const node = makeElement(tag);
      node.namespaceURI = ns;
      return node;
    },
    createTextNode(text) { return { textContent: text, nodeType: 3 }; },
    getElementById(id) { return registry[id] || null; },
    registerElement(id, node) { registry[id] = node; },
  };
}

// ---------------------------------------------------------------------------
// Sandbox factory
// ---------------------------------------------------------------------------

function makeSandbox(opts = {}) {
  const doc = opts.document || makeDocument();
  const sandbox = {
    document: doc,
    SVG_NS: "http://www.w3.org/2000/svg",
  };
  createContext(sandbox);
  runInContext(CORE_DOM, sandbox);
  return sandbox;
}

// ---------------------------------------------------------------------------
// catalogGroups — pure data extraction, no DOM needed
// ---------------------------------------------------------------------------

test("catalogGroups: bare array passes through", () => {
  const sb = makeSandbox();
  const input = [{ id: "a" }, { id: "b" }];
  assert.equal(sb.catalogGroups(input), input);
});

test("catalogGroups: envelope with providers key extracts the array", () => {
  const sb = makeSandbox();
  const providers = [{ id: "anthropic" }];
  assert.equal(sb.catalogGroups({ providers }), providers);
});

test("catalogGroups: non-array, non-envelope returns empty array", () => {
  const sb = makeSandbox();
  assert.equal(sb.catalogGroups(null).length, 0);
  assert.equal(sb.catalogGroups(undefined).length, 0);
  assert.equal(sb.catalogGroups("string").length, 0);
  assert.equal(sb.catalogGroups({}).length, 0);
  assert.equal(sb.catalogGroups(42).length, 0);
});

// ---------------------------------------------------------------------------
// el — element builder with props, children, dataset, attrs, style, text
// ---------------------------------------------------------------------------

test("el: creates element with tag and returns it", () => {
  const sb = makeSandbox();
  const node = sb.el("div");
  assert.equal(node.tagName, "div");
});

test("el: sets simple props (className, type, textContent)", () => {
  const sb = makeSandbox();
  const node = sb.el("button", { className: "toggle", type: "button", textContent: "Click" });
  assert.equal(node.className, "toggle");
  assert.equal(node.type, "button");
  assert.equal(node.textContent, "Click");
});

test("el: skips undefined and null props", () => {
  const sb = makeSandbox();
  const node = sb.el("div", { className: undefined, type: null, id: "kept" });
  // className and type were skipped (undefined/null), id should be set
  assert.equal(node.id, "kept");
});

test("el: dataset is assigned via Object.assign", () => {
  const sb = makeSandbox();
  const node = sb.el("div", { dataset: { foo: "bar", baz: "qux" } });
  assert.equal(node.dataset.foo, "bar");
  assert.equal(node.dataset.baz, "qux");
});

test("el: attrs are set via setAttribute, skipping undefined/null", () => {
  const sb = makeSandbox();
  const node = sb.el("input", { attrs: { type: "text", placeholder: "enter", "data-x": undefined } });
  assert.equal(node.getAttribute("type"), "text");
  assert.equal(node.getAttribute("placeholder"), "enter");
  assert.equal(node.getAttribute("data-x"), null);
});

test("el: style object is assigned via Object.assign", () => {
  const sb = makeSandbox();
  const node = sb.el("div", { style: { background: "red", width: "10px" } });
  assert.equal(node.style.background, "red");
  assert.equal(node.style.width, "10px");
});

test("el: children are appended via appendAll", () => {
  const sb = makeSandbox();
  const child1 = sb.el("span", { textContent: "A" });
  const child2 = sb.el("span", { textContent: "B" });
  const parent = sb.el("div", null, [child1, child2]);
  assert.equal(parent.children.length, 2);
  assert.equal(parent.children[0].textContent, "A");
  assert.equal(parent.children[1].textContent, "B");
});

test("el: single child (non-array) is wrapped", () => {
  const sb = makeSandbox();
  const child = sb.el("hr");
  const parent = sb.el("div", null, child);
  assert.equal(parent.children.length, 1);
  assert.equal(parent.children[0], child);
});

// ---------------------------------------------------------------------------
// svgEl and svgText
// ---------------------------------------------------------------------------

test("svgEl: creates element in SVG namespace with attrs", () => {
  const sb = makeSandbox();
  const node = sb.svgEl("circle", { cx: "50", cy: "50", r: "25", fill: "blue" });
  assert.equal(node.tagName, "circle");
  assert.equal(node.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(node.getAttribute("cx"), "50");
  assert.equal(node.getAttribute("fill"), "blue");
});

test("svgEl: skips undefined/null attrs", () => {
  const sb = makeSandbox();
  const node = sb.svgEl("line", { x1: "0", y1: undefined, x2: null, y2: "100" });
  assert.equal(node.getAttribute("x1"), "0");
  assert.equal(node.getAttribute("y1"), null);
  assert.equal(node.getAttribute("x2"), null);
  assert.equal(node.getAttribute("y2"), "100");
});

test("svgEl: children are appended", () => {
  const sb = makeSandbox();
  const child = sb.svgEl("circle", { r: "5" });
  const parent = sb.svgEl("g", null, [child]);
  assert.equal(parent.children.length, 1);
});

test("svgText: creates SVG element with text content", () => {
  const sb = makeSandbox();
  const node = sb.svgText("text", { x: "10", y: "20" }, "Hello");
  assert.equal(node.tagName, "text");
  assert.equal(node.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(node.getAttribute("x"), "10");
  assert.equal(node.textContent, "Hello");
});

// ---------------------------------------------------------------------------
// appendAll — child appending with null/undefined/false filtering
// ---------------------------------------------------------------------------

test("appendAll: skips null, undefined, and false children", () => {
  const sb = makeSandbox();
  const node = sb.el("div");
  const real = sb.el("span");
  sb.appendAll(node, [null, real, undefined, false, sb.el("hr")]);
  assert.equal(node.children.length, 2);
});

test("appendAll: null/undefined children argument is a no-op", () => {
  const sb = makeSandbox();
  const node = sb.el("div");
  sb.appendAll(node, null);
  sb.appendAll(node, undefined);
  assert.equal(node.children.length, 0);
});

// ---------------------------------------------------------------------------
// clear — removes children from a registered element
// ---------------------------------------------------------------------------

test("clear: removes children from the element registered by id", () => {
  const doc = makeDocument();
  const node = makeElement("div");
  node.append(makeElement("span"));
  node.append(makeElement("span"));
  doc.registerElement("myId", node);

  const sb = makeSandbox({ document: doc });
  const result = sb.clear("myId");
  assert.equal(result, node);
  assert.equal(node.children.length, 0);
});

test("clear: returns null for unknown id", () => {
  const sb = makeSandbox();
  assert.equal(sb.clear("nonexistent"), null);
});

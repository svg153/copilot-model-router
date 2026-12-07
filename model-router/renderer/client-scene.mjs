// Client section "3D tab" (split from renderer.mjs, issue #13).
//
// Issue #466 split: the scenePoints() + buildScene() render helpers moved to
// ./client-scene-render.mjs. This module stays the assembler — it concatenates
// the chunks back with join("\n") so CLIENT_SCENE is byte-identical to the
// original template (test/__golden__/client-scene.js is the proof, and
// scripts/update-goldens.mjs --check guards it in CI).
import { CLIENT_SCENE_RENDER } from "./client-scene-render.mjs";

export const CLIENT_SCENE = [
  String.raw`// --- 3D tab -----------------------------------------------------------------

var three = null;
var sceneSignature = null;
var sceneFailedFor = null;
var sceneResetView = null;
var sceneSetSpin = null;
var sceneResize = null;
var sceneButtonsWired = false;

/** Rebuild only when the filter really changed, not on every tab switch. */
function currentSceneSignature() {
  var picked = "all";
  if (filters.picked) {
    picked = Object.keys(filters.picked).filter(function (key) { return filters.picked[key]; }).sort().join(",");
  }
  var vendors = "all";
  if (sceneVendors) vendors = Object.keys(sceneVendors).sort().join(",");
  return filters.provider + "|" + picked + "|" + vendors + "|" +
    (onlyMine ? "mine" : "all") + "|" +
    (sceneShowUnpriced ? "px" : "nopx") + "|" +
    (sceneShowEstimated ? "est" : "noest") + "|" +
    benchRows.length + "|" + allModels().length;
}

/**
 * Plots the scored rows that survive the scope and the 3D filters. The
 * provider/model filter does not remove anything here: it only decides which
 * spheres get a ring and which ones fade, so the landscape stays comparable.
 */`,
  CLIENT_SCENE_RENDER,
  String.raw`function disposeScene() {
  if (sceneResetView) sceneResetView = null;
  if (sceneSetSpin) sceneSetSpin(false);
  sceneSetSpin = null;
  if (sceneResize) { window.removeEventListener("resize", sceneResize); sceneResize = null; }
  if (!three) return;
  var host = document.getElementById("scene3d");
  try {
    if (three.domElement && three.domElement.parentNode === host) host.removeChild(three.domElement);
    three.dispose();
  } catch (error) { /* a lost WebGL context can throw on teardown; nothing left to do */ }
  three = null;
  sceneSignature = null;
  var tip = document.getElementById("sceneTip");
  if (tip) tip.style.display = "none";
}

async function ensureScene() {
  wireSceneButtons();
  var signature = currentSceneSignature();
  if (three && sceneSignature === signature) return;
  if (three) disposeScene();
  if (sceneFailedFor === signature) return;

  var host = document.getElementById("scene3d");
  clearSceneMessages();
  try {
    var module = await import("/vendor/three.module.min.js");
    three = buildScene(module);
    sceneSignature = signature;
    if (!three) {
      sceneFailedFor = signature;
      sceneMessage(L("No hay datos de benchmark suficientes para dibujar el mapa.", "Not enough benchmark data to draw the map."));
    }
  } catch (error) {
    sceneFailedFor = signature;
    sceneMessage(L("No se pudo cargar el visor 3D (", "Could not load the 3D viewer (") + (error && error.message ? error.message : L("error desconocido", "unknown error")) +
      L("). La pestaña Comparativa tiene exactamente los mismos datos.", "). The Comparison tab has exactly the same data."));
  }
}

function sceneMessage(text) {
  var host = document.getElementById("scene3d");
  host.append(el("p", { className: "small muted scene-message", style: { padding: "16px" }, textContent: text }));
}

function clearSceneMessages() {
  document.querySelectorAll("#scene3d .scene-message").forEach(function (node) { node.remove(); });
}

function toggleSceneVendor(vendor) {
  var next = {};
  if (sceneVendors) {
    Object.keys(sceneVendors).forEach(function (key) { if (sceneVendors[key]) next[key] = true; });
  } else {
    // Seed with what is on screen, so the first click isolates one vendor
    // instead of narrowing the map down to that vendor alone.
    scenePoints().forEach(function (point) { next[point.vendor] = true; });
  }
  if (next[vendor]) delete next[vendor]; else next[vendor] = true;
  sceneVendors = Object.keys(next).length ? next : null;
  renderFiltered();
}

function syncSceneButtons() {
  [
    ["sceneMine", onlyMine],
    ["sceneUnpriced", sceneShowUnpriced],
    ["sceneEstimated", sceneShowEstimated]
  ].forEach(function (pair) {
    var node = document.getElementById(pair[0]);
    if (node) node.setAttribute("aria-pressed", pair[1] ? "true" : "false");
  });
}

function renderSceneLegend() {
  var legend = clear("sceneLegend");
  var vendors = {};
  var points = scenePoints();
  points.forEach(function (point) { vendors[point.vendor] = true; });
  var names = Object.keys(vendors).sort();
  if (sceneVendors) {
    legend.append(el("button", {
      className: "toggle", type: "button", textContent: L("Todos los fabricantes", "All vendors"),
      onclick: function () { sceneVendors = null; renderFiltered(); }
    }));
  }
  names.forEach(function (vendor) {
    var on = !sceneVendors || sceneVendors[vendor] === true;
    legend.append(el("button", {
      className: "toggle",
      type: "button",
      attrs: { "aria-pressed": on ? "true" : "false" },
      title: L("Mostrar u ocultar ", "Show or hide ") + vendor,
      onclick: function () { toggleSceneVendor(vendor); }
    }, [
      el("span", { className: "swatch", style: { background: vendorColor(vendor) } }),
      el("span", { textContent: " " + vendor })
    ]));
  });
  var highlighted = points.filter(function (point) { return point.mine; }).length;
  var unpriced = points.filter(function (point) { return point.cost === null; }).length;
  legend.append(el("span", {
    className: "tiny",
    textContent: points.length + L(" esferas en pantalla · ", " spheres on screen · ") + highlighted + L(" resaltadas con halo", " highlighted with halo") +
      (filterActive() ? " (" + activeModels().length + L(" pasan el filtro de arriba)", " pass the filter above)") : "")
  }));
  if (unpriced) {
    legend.append(el("span", {
      className: "tiny",
      textContent: unpriced + L(" esferas huecas: sin precio público, fuera del eje X", " hollow spheres: no public price, off the X axis")
    }));
  }
  syncSceneButtons();
  renderAxisKey();
}

function renderAxisKey() {
  var host = document.getElementById("sceneAxes");
  if (!host) return;
  clear("sceneAxes");
  [
    ["#c07800", L("x · Precio", "x · Price"), L("izquierda barato → derecha caro, en escala logarítmica", "cheap on the left → expensive on the right, log scale")],
    ["#157f3c", L("y · Nota global", "y · Overall score"), L("abajo el peor modelo medido → arriba el mejor (escala 0–100)", "worst measured model at the bottom → best at the top (0–100 scale)")],
    ["#2461b8", L("z · Velocidad", "z · Speed"), L("fondo lento → frente rápido, en tokens por segundo", "slow at the back → fast at the front, in tokens per second")]
  ].forEach(function (axis) {
    host.append(el("span", null, [
      el("span", { className: "swatch", style: { background: axis[0] } }),
      el("b", { textContent: axis[1] }),
      el("span", { textContent: " " + axis[2] })
    ]));
  });
}

function wireSceneButtons() {
  if (sceneButtonsWired) return;
  sceneButtonsWired = true;
  var reset = document.getElementById("sceneReset");
  if (reset) reset.addEventListener("click", function () { if (sceneResetView) sceneResetView(); });
  var spin = document.getElementById("sceneSpin");
  if (spin) {
    spin.addEventListener("click", function () {
      var on = spin.getAttribute("aria-pressed") !== "true";
      spin.setAttribute("aria-pressed", on ? "true" : "false");
      if (sceneSetSpin) sceneSetSpin(on);
    });
  }
  [
    ["sceneMine", function (on) { onlyMine = on; }],
    ["sceneEstimated", function (on) { sceneShowEstimated = on; }],
    ["sceneUnpriced", function (on) { sceneShowUnpriced = on; }]
  ].forEach(function (pair) {
    var node = document.getElementById(pair[0]);
    if (!node) return;
    node.addEventListener("click", function () {
      var on = node.getAttribute("aria-pressed") !== "true";
      pair[1](on);
      node.setAttribute("aria-pressed", on ? "true" : "false");
      renderFiltered();
    });
  });
}
`,
].join("\n");

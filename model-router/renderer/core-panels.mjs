// Issue #920: on-demand panel chunk loader. Lives inside CLIENT_CORE so the
// Routers tab wiring in the actions chunk can call ensurePanelChunk() without
// the heavy panel code being in the eager entry. The loopback server serves
// the chunk sources at /panels/health.js, /panels/history.js and
// /panels/guide.js (issue #942) (Cache-Control:
// no-store); the CSP script-src is 'self' + hashes, so same-origin external
// scripts are allowed. No innerHTML — the chunks only declare plain function
// declarations in the shared script scope.
export const CORE_PANELS = String.raw`var panelChunks = {
  health: { src: "/panels/health.js", status: "idle", queue: [] },
  history: { src: "/panels/history.js", status: "idle", queue: [] },
  guide: { src: "/panels/guide.js", status: "idle", queue: [] },
  compare: { src: "/panels/compare.js", status: "idle", queue: [] },
  // Issue #963 (round 2): the 3D scene and the Bench panel renderers are only
  // needed once their tab is on screen, so they load on demand like the rest.
  scene: { src: "/panels/scene.js", status: "idle", queue: [] },
  benchPanel: { src: "/panels/bench-panel.js", status: "idle", queue: [] },
  // Issue #981 (round 3): the saved-routers panel (cards, editor, undo, bulk
  // export/import) is not part of first paint, so it loads on demand when the
  // Routers tab activates.
  routers: { src: "/panels/routers.js", status: "idle", queue: [] }
};

function ensurePanelChunk(name, ready) {
  var chunk = panelChunks[name];
  if (!chunk) return;
  if (typeof ready === "function") chunk.queue.push(ready);
  if (chunk.status === "loaded") {
    chunk.queue.splice(0).forEach(function (fn) { try { fn(); } catch (_) {} });
    return;
  }
  if (chunk.status === "loading") return;
  chunk.status = "loading";
  try {
    var script = document.createElement("script");
    script.src = chunk.src;
    script.addEventListener("load", function () {
      chunk.status = "loaded";
      chunk.queue.splice(0).forEach(function (fn) { try { fn(); } catch (_) {} });
    });
    script.addEventListener("error", function () {
      // Keep the queue so a later activation can retry the injection.
      chunk.status = "failed";
    });
    document.head.appendChild(script);
  } catch (_) {
    chunk.status = "failed";
  }
}
`;

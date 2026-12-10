// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: the strings moved to per-panel sibling modules; this file stays as
// the compatible re-export facade so existing imports keep working unchanged.
export { headerHtml, barTopHtml, tabsHtml } from "./body-strings-chrome.mjs";
export { routingHtml } from "./body-strings-routing.mjs";
export { routersHtml } from "./body-strings-routers.mjs";
export { catalogHtml } from "./body-strings-catalog.mjs";
export { benchHtml } from "./body-strings-bench.mjs";
export { sceneHtml } from "./body-strings-scene.mjs";
export { guideHtml } from "./body-strings-guide.mjs";

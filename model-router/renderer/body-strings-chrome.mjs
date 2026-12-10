// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: this module was split per panel; body-strings.mjs re-exports it.
// Page chrome: header, top action bar and tab navigation.

/** The page header: logo, title, subtitle and language toggle. */
export function headerHtml() {
    return `<header>
  <div class="head-row">
    <div class="logo" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="24" height="24"><circle cx="5" cy="6" r="2.2"></circle><circle cx="5" cy="18" r="2.2"></circle><circle cx="19" cy="12" r="2.2"></circle><path d="M7.2 6H12a4 4 0 0 1 4 4v0a4 4 0 0 1-4 4H7.2"></path><path d="M7.2 18H12"></path></svg>
    </div>
    <div>
      <h1>Model Router</h1>
      <p class="sub"><span class="ie">Decide qué modelo atiende cada tarea: los del plan de GitHub Copilot para lo que exige calidad, y los del proveedor externo (tu propia clave, sin coste por petición premium) para el trabajo masivo.</span><span class="ien">Decide which model handles each task: GitHub Copilot plan models for quality-critical work, and external-provider models (your own key, no per-request premium cost) for bulk work.</span></p>
    </div>
    <button id="langToggle" class="lang-toggle" type="button" title="Cambiar idioma / Change language" aria-label="Cambiar idioma / Change language"><span class="lt-opt lt-es">ES</span><span class="lt-sep">|</span><span class="lt-opt lt-en">EN</span></button>
  </div>
</header>`;
}

/** The top action bar: apply, reset, refresh and the status line. */
export function barTopHtml() {
    return `<div class="bar-top">
  <button id="apply" class="primary"><span class="ie">Guardar y aplicar</span><span class="ien">Save and apply</span></button>
  <button id="reset" class="danger"><span class="ie">Restaurar valores por defecto</span><span class="ien">Restore defaults</span></button>
  <button id="refresh"><span class="ie">Actualizar datos</span><span class="ien">Refresh data</span></button>
  <span id="status" class="status"></span>
</div>`;
}

/** The tab navigation. */
export function tabsHtml() {
    return `<nav class="tabs" id="tabs" role="tablist">
  <button data-tab="routing" role="tab" id="tab-routing" aria-controls="panel-routing" aria-selected="true" tabindex="0"><svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="16 3 21 3 21 8"></polyline><line x1="4" y1="20" x2="21" y2="3"></line><polyline points="21 16 21 21 16 21"></polyline><line x1="15" y1="15" x2="21" y2="21"></line><line x1="4" y1="4" x2="9" y2="9"></line></svg><span class="ie">Enrutado</span><span class="ien">Routing</span></button>
  <button data-tab="routers" role="tab" id="tab-routers" aria-controls="panel-routers" aria-selected="false" tabindex="-1"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg><span class="ie">Routers</span><span class="ien">Routers</span></button>
  <button data-tab="catalog" role="tab" id="tab-catalog" aria-controls="panel-catalog" aria-selected="false" tabindex="-1"><svg viewBox="0 0 24 24" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg><span class="ie">Catálogo</span><span class="ien">Catalog</span></button>
  <button data-tab="bench" role="tab" id="tab-bench" aria-controls="panel-bench" aria-selected="false" tabindex="-1"><svg viewBox="0 0 24 24" aria-hidden="true"><line x1="18" y1="20" x2="18" y2="10"></line><line x1="12" y1="20" x2="12" y2="4"></line><line x1="6" y1="20" x2="6" y2="14"></line></svg><span class="ie">Comparativa</span><span class="ien">Benchmarks</span></button>
  <button data-tab="scene" role="tab" id="tab-scene" aria-controls="panel-scene" aria-selected="false" tabindex="-1"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>3D</button>
  <button data-tab="guide" role="tab" id="tab-guide" aria-controls="panel-guide" aria-selected="false" tabindex="-1"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path></svg><span class="ie">Guía</span><span class="ien">Guide</span></button>
</nav>`;
}

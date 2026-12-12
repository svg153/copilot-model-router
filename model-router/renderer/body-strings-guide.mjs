// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: this module was split per panel; body-strings.mjs re-exports it.
// Guide tab.

/** The guide tab. */
export function guideHtml() {
    return `<section class="panel" data-panel="guide" id="panel-guide" role="tabpanel" aria-labelledby="tab-guide">
  <div class="section">
    <div class="tabs guide-tabs" id="guideTabs" role="tablist">
      <button data-guide-tab="guide" role="tab" id="guide-tab-guide" aria-controls="guide-panel-guide" aria-selected="true" tabindex="0"><span class="ie">Guía rápida</span><span class="ien">Quick guide</span></button>
      <button data-guide-tab="sources" role="tab" id="guide-tab-sources" aria-controls="guide-panel-sources" aria-selected="false" tabindex="-1"><span class="ie">De dónde salen los datos</span><span class="ien">Where the data comes from</span></button>
      <button data-guide-tab="playground" role="tab" id="guide-tab-playground" aria-controls="guide-panel-playground" aria-selected="false" tabindex="-1"><span class="ie">Playground</span><span class="ien">Playground</span></button>
    </div>
    <div class="guide-tabpanel" id="guide-panel-guide" role="tabpanel" aria-labelledby="guide-tab-guide" data-active="true">
      <p class="sub"><span class="ie">Todo lo que hace este panel, explicado sin dar nada por sabido.</span><span class="ien">Everything this panel does, explained without assuming prior knowledge.</span></p>
      <dl class="defs" id="guideDefs"></dl>
    </div>
    <div class="guide-tabpanel" id="guide-panel-sources" role="tabpanel" aria-labelledby="guide-tab-sources" data-active="false" hidden>
      <dl class="defs" id="sourceDefs"></dl>
      <div class="note" id="sourceMeta"></div>
    </div>
    <div class="guide-tabpanel" id="guide-panel-playground" role="tabpanel" aria-labelledby="guide-tab-playground" data-active="false" hidden>
      <p class="sub"><span class="ie">Simulación en seco (issue #896): escribe un prompt y comprueba qué ruta, modelo y esfuerzo elegiría el router, sin llamar a ningún proveedor ni guardar nada.</span><span class="ien">Dry-run simulation (issue #896): type a prompt and see which route, model, and effort the router would pick, without calling any provider or saving anything.</span></p>
      <div class="pg-controls" id="pgControls" role="group">
        <label for="pgRouter" class="pg-label"><span class="ie">Router</span><span class="ien">Router</span>
          <select id="pgRouter"></select>
        </label>
        <label for="pgPrompt" class="pg-label pg-label-wide"><span class="ie">Prompt</span><span class="ien">Prompt</span>
          <textarea id="pgPrompt" class="pg-prompt" rows="4"></textarea>
        </label>
        <button id="pgRun" type="button"><span class="ie">Simular decisión</span><span class="ien">Simulate decision</span></button>
      </div>
      <span id="pgStatus" class="status" role="status"></span>
      <dl class="defs" id="pgResult"></dl>
    </div>
  </div>
  <div class="section">
    <h2><span class="ie">Atajos de teclado</span><span class="ien">Keyboard shortcuts</span></h2>
    <p class="sub"><span class="ie">Los atajos globales del panel. No se disparan cuando el foco está en un campo de texto (entrada, área de texto o elemento editable) ni cuando hay un modal abierto.</span><span class="ien">The panel's global shortcuts. They never fire when focus is in a text field (input, textarea, or editable element) or when a modal is open.</span></p>
    <dl class="defs">
      <dt><span class="mono">Ctrl+S</span></dt>
      <dd><span class="ie">Guarda el enrutado: la misma acción que el botón «Guardar y aplicar».</span><span class="ien">Saves the routing: the same action as the «Save and apply» button.</span></dd>
      <dt><span class="mono">Ctrl+Enter</span> / <span class="mono">Cmd+Enter</span></dt>
      <dd><span class="ie">Aplica el router activo (o el primero de la lista) mostrando primero el preview de cambios; exige confirmación en el modal.</span><span class="ien">Applies the active router (or the first one in the list) after showing the change preview; requires confirmation in the modal.</span></dd>
      <dt><span class="mono">/</span></dt>
      <dd><span class="ie">Abre la pestaña Catálogo y enfoca la búsqueda de modelos.</span><span class="ien">Opens the Catalog tab and focuses the model search.</span></dd>
      <dt><span class="mono">Alt+1 … Alt+6</span></dt>
      <dd><span class="ie">Cambia de pestaña: 1 Enrutado, 2 Routers, 3 Catálogo, 4 Comparativa, 5 3D, 6 Guía.</span><span class="ien">Switches tabs: 1 Routing, 2 Routers, 3 Catalog, 4 Benchmarks, 5 3D, 6 Guide.</span></dd>
    </dl>
  </div>
  <div class="section">
    <h2><span class="ie">Traer tu propia clave</span><span class="ien">Bring your own key</span></h2>
    <p class="sub"><span class="ie">Los modelos que aparecen bajo un segundo proveedor no los sirve GitHub: se facturan contra la cuenta de ese proveedor, con la clave que hayas configurado en la aplicación. Por eso en este panel se marcan como <span class="mono">externo</span> y su precio se muestra en dólares de API, no en categorías del plan. Son la pieza clave del ahorro: el trabajo repetitivo se va ahí y la cuota premium se reserva para pensar.</span><span class="ien">Models that appear under a second provider are not served by GitHub: they're billed against that provider's account, with the key you configured in the app. That's why this panel marks them as <span class="mono">external</span> and shows their price in API dollars, not plan tiers. They're the key to saving: repetitive work goes there and the premium quota is reserved for thinking.</span></p>
  </div>
</section>`;
}

// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: this module was split per panel; body-strings.mjs re-exports it.
// Routing tab.

/** The routing tab. */
export function routingHtml() {
    return `<section class="panel" data-panel="routing" id="panel-routing" role="tabpanel" aria-labelledby="tab-routing" data-active="true">
  <div class="banner hidden" id="filterBanner"></div>
  <div class="section">
    <h2><span class="ie">Roles del flujo de trabajo</span><span class="ien">Workflow roles</span></h2>
    <p class="sub"><span class="ie">El flujo de trabajo <span class="mono">orchestrate → plan → execute → verify</span> tiene cuatro etapas. Orchestrate descompone la tarea y entrega los objetivos a Plan; no implementa cambios. Elige aquí el modelo y el esfuerzo de razonamiento de cada etapa.</span><span class="ien">The workflow <span class="mono">orchestrate → plan → execute → verify</span> has four stages. Orchestrate breaks down the task and hands the goals to Plan; it does not implement changes. Choose the model and reasoning effort for each stage here.</span></p>
    <div id="roles"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Trail de failover</span><span class="ien">Failover trail</span></h2>
    <p class="sub"><span class="ie">Último resultado de enrutado con failover reportado: qué modelo sirvió la petición, si se usó la cadena de fallback y los intentos. Cuando el servidor no ha reportado un resultado, cada valor se muestra como «n/a».</span><span class="ien">Latest reported failover-aware routing result: which model served the request, whether the fallback chain was used, and the attempts. When the server has not reported a result, every value shows as «n/a».</span></p>
    <dl class="defs" id="failoverTrail"></dl>
  </div>

  <div class="section">
    <h2><span class="ie">Subagentes fijados</span><span class="ien">Pinned subagents</span></h2>
    <p class="sub"><span class="ie">Los subagentes que lanza el agente principal (búsquedas, revisiones, investigaciones). Fijar un modelo aquí evita que cada llamada elija por su cuenta uno más caro.</span><span class="ien">The subagents launched by the main agent (searches, reviews, investigations). Pinning a model here stops each call from choosing a pricier one on its own.</span></p>
    <div id="subagents"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Importar routing.json</span><span class="ien">Import routing.json</span></h2>
    <p class="sub"><span class="ie">Pega o carga un routing.json completo. «Vista previa» valida el documento contra el catálogo y muestra el diff sin guardar nada (dry-run); «Aplicar» reemplaza el enrutado actual solo si la vista previa fue válida y confirmas. Si otra escritura cambió el enrutado mientras tanto, el servidor responde un conflicto (412) y nada se sobrescribe.</span><span class="ien">Paste or load a complete routing.json. «Preview» validates the document against the catalog and shows the diff without saving anything (dry-run); «Apply» replaces the current routing only if the preview was valid and you confirm. If another write changed the routing meanwhile, the server answers a conflict (412) and nothing is overwritten.</span></p>
    <label class="sub" for="routingImportText"><span class="ie">Contenido de routing.json</span><span class="ien">routing.json content</span></label>
    <textarea id="routingImportText" rows="8" aria-label="Contenido de routing.json a importar / routing.json content to import" spellcheck="false"></textarea>
    <div style="display:flex; gap:6px; margin-top:6px">
      <button id="routingImportFile" title="Carga un fichero .json en el cuadro de texto. / Loads a .json file into the text box."><span class="ie">Cargar fichero</span><span class="ien">Load file</span></button>
      <button id="routingImportPreview" title="Valida el documento y muestra el diff sin guardar nada. / Validates the document and shows the diff without saving anything."><span class="ie">Vista previa</span><span class="ien">Preview</span></button>
      <button id="routingImportApply" disabled title="Reemplaza el enrutado actual con el documento importado. Se habilita tras una vista previa válida. / Replaces the current routing with the imported document. Enabled after a valid preview."><span class="ie">Aplicar importación</span><span class="ien">Apply import</span></button>
    </div>
    <p class="sub" id="routingImportStatus" role="status"></p>
    <div id="routingImportDiff"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Qué significa cada ajuste</span><span class="ien">What each setting means</span></h2>
    <dl class="defs" id="routingDefs"></dl>
  </div>
</section>`;
}

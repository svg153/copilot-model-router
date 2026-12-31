// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: this module was split per panel; body-strings.mjs re-exports it.
// Routers tab.

/** The routers tab. */
export function routersHtml() {
    return `<section class="panel" data-panel="routers" id="panel-routers" role="tabpanel" aria-labelledby="tab-routers">
  <div class="banner hidden" id="routersBanner"></div>
  <div class="section">
    <h2><span class="ie">Salud</span><span class="ien">Health</span></h2>
    <p class="sub" id="routerHealthDesc"><span class="ie">Panel agregado: drift de los routers guardados contra el catálogo vivo, los modelos fijados activamente, el último trail de failover reportado y las métricas de aplicar/importar/deshacer. Se consulta al abrir la página y con «Actualizar datos»; lo que el servidor no puede reportar se muestra como «n/a».</span><span class="ien">Aggregated panel: drift of the saved routers against the live catalog, the actively pinned models, the last reported failover trail, and the apply/import/undo metrics. Fetched on page load and on «Refresh data»; anything the server cannot report shows as «n/a».</span></p>
    <div id="routerHealth"></div>
  </div>
  <div class="section">
    <h2><span class="ie">Historial</span><span class="ien">History</span></h2>
    <p class="sub"><span class="ie">Registro durable de los últimos cambios del router (guardado, borrado, importación, aplicación y restauración), consultado bajo demanda con «Actualizar historial». «Restaurar» revuelve la pila de snapshots: los routers vuelven al estado guardado justo antes del último cambio (la misma pila que usa «Deshacer»). Si otra ventana guardó entre medias, el servidor responde un conflicto 412 con el listado actual en vez de pisarlo.</span><span class="ien">Durable log of the last router changes (save, delete, import, apply and restore), fetched on demand with «Refresh history». «Restore» walks the snapshot stack: routers go back to the state saved right before the last change (the same stack «Undo» uses). If another window saved in between, the server answers a 412 conflict with the current listing instead of clobbering it.</span></p>
    <div style="display:flex; gap:6px">
      <button id="routerHistoryRefresh" aria-label="Actualizar el historial de routers desde el servidor" title="Consulta GET /routers/history y refresca el listado. / Queries GET /routers/history and refreshes the listing."><span class="ie">Actualizar historial</span><span class="ien">Refresh history</span></button>
      <button id="routerHistoryRestore" aria-label="Restaurar el último snapshot de routers" title="Pide confirmación y revuelve la pila de snapshots; si otra ventana guardó entre medias, el servidor responde conflicto y no se escribe nada. / Asks for confirmation and walks the snapshot stack; if another window saved in between, the server answers a conflict and nothing is written."><span class="ie">Restaurar último snapshot</span><span class="ien">Restore last snapshot</span></button>
    </div>
    <ul id="routerHistoryList"></ul>
    <p class="sub" id="routerHistoryStatus" aria-live="polite"></p>
  </div>
  <div class="section">
    <h2><span class="ie">Routers guardados</span><span class="ien">Saved routers</span></h2>
    <p class="sub"><span class="ie">Un router es un conjunto de rutas con condiciones <span class="mono">when</span>. «Aplicar router» fija los modelos de cada ruta en los roles del flujo de trabajo; los ids que no existan en el catálogo se reportan, nunca se sustituyen.</span><span class="ien">A router is a set of routes with <span class="mono">when</span> conditions. "Apply router" pins each route's models onto the workflow roles; ids missing from the catalog are reported, never substituted.</span></p>
    <div class="filters-row mb10">
      <label for="routersSearch" class="filters-label"><span class="ie">Buscar</span><span class="ien">Search</span></label>
      <input type="text" id="routersSearch" class="catalog-search-input">
      <label for="routersProviderFilter" class="filters-label"><span class="ie">Proveedor</span><span class="ien">Provider</span></label>
      <select id="routersProviderFilter" class="catalog-search-input"></select>
    </div>
    <div id="routersList"></div>
    <p class="sub" id="routersStatus"></p>
    <p class="sub"><span id="routersUndoInfo" class="chip"><span class="ie">Deshacer disponible: 0</span><span class="ien">Undos available: 0</span></span></p>
    <button id="routersUndo" title="Restaura el snapshot completo: los routers vuelven al estado guardado justo antes del último cambio, y se puede repetir con el cambio anterior. / Restores the full snapshot: routers go back to the state saved right before the last change, and it can be repeated for the change before that."><span class="ie">Deshacer: restaura el snapshot completo de routers</span><span class="ien">Undo: restores the full routers snapshot</span></button>
    <div style="display:flex; gap:6px; margin-top:6px">
      <button id="routersExport" title="Descarga un JSON portable con el enrutado y los routers actuales, saneado para no incluir ningún secreto. / Downloads a portable JSON with the current routing and routers, sanitized so it never includes any secret."><span class="ie">Exportar perfil</span><span class="ien">Export profile</span></button>
      <button id="routersImport" title="Reemplaza el enrutado y los routers actuales con un perfil exportado. El servidor valida el perfil antes de escribir y «Deshacer» restaura los routers en un solo paso. / Replaces the current routing and routers with an exported profile. The server validates the profile before writing and «Undo» restores the routers in a single step."><span class="ie">Importar perfil</span><span class="ien">Import profile</span></button>
    </div>
    <p class="sub"><span class="ie">Cada guardado, renombrado o borrado apila un snapshot de la carpeta routers, salvo la primera creación sobre una carpeta vacía y sin historial: no hay estado anterior que capturar, así que no apila nivel y no es deshacible; «Deshacer» restaura el último y retira ese nivel, así que pulsándolo varias veces se desmonta el historial cambio a cambio, hacia atrás. La pila admite como máximo 10 snapshots: el más antiguo cae cuando se llena. Cuando ya no queda ninguno, deshacer responde que no hay una versión anterior que deshacer (error, no un éxito vacío). El snapshot guarda también el marker del renombrado, por lo que deshacer un rename recupera el nombre previo y borra el fichero nuevo en el mismo paso. Cada nivel reproduce la carpeta entera, de modo que los routers creados después de ese nivel sí desaparecen al llegar su turno.</span><span class="ien">Every save, rename or delete pushes a snapshot of the routers folder onto a stack, except the very first creation over an empty folder with no history: there is no earlier state to capture, so it pushes no level and is not undoable; "Undo" restores the newest one and pops that level, so pressing it repeatedly dismantles the history change by change, backwards. The stack holds at most 10 snapshots: the oldest one falls off once it is full. When no snapshot is left, undo reports that there is no previous version to undo (an error, never an empty success). Each snapshot also stores the rename marker, so undoing a rename restores the previous name and deletes the new file in the same step. Each level captures the whole folder, so routers created after that level do disappear when its turn comes.</span></p>
  </div>

  <div class="section">
    <h2><span class="ie">Editor de router</span><span class="ien">Router editor</span></h2>
    <div id="routerEditor"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Cómo decide el router</span><span class="ien">How the router decides</span></h2>
    <p class="sub"><span class="ie">Con <span class="mono">switching: auto</span>, el flujo <span class="mono">plan-then-execute</span> consulta a un modelo barato (el rol execute) antes de cada etapa: elige la ruta cuya condición <span class="mono">when</span> encaja y fija su modelo en esa etapa. Si la respuesta no nombra una ruta válida, la etapa conserva su modelo predeterminado. Para decidir a mano, usa el workflow <span class="mono">router-decide</span> con <span class="mono">{ task }</span>. El enrutado actúa en las fronteras de delegación (etapas del workflow, subagentes, arranque de sesión); no puede re-enrutar un turno ya en marcha.</span><span class="ien">With <span class="mono">switching: auto</span>, the <span class="mono">plan-then-execute</span> workflow consults a cheap model (the execute role) before each stage: it picks the route whose <span class="mono">when</span> condition matches and pins that stage to its model. If the answer names no valid route, the stage keeps its default model. To decide by hand, use the <span class="mono">router-decide</span> workflow with <span class="mono">{ task }</span>. Routing acts at delegation boundaries (workflow stages, subagents, session kickoff); it cannot re-route a turn already in flight.</span></p>
  </div>
</section>`;
}

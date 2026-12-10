// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: this module was split per panel; body-strings.mjs re-exports it.
// Catalog tab.

/** The catalog tab. */
export function catalogHtml() {
    return `<section class="panel" data-panel="catalog" id="panel-catalog" role="tabpanel" aria-labelledby="tab-catalog">
  <div class="section">
    <h2><span class="ie">Catálogo en vivo y diagnósticos de enrutado</span><span class="ien">Live catalog and routing diagnostics</span></h2>
    <p class="sub" id="catalogSub"><span class="ie">Modelos reportados por el runtime de la sesión actual. Esto no es un registro de proveedores ni una prueba de credenciales.</span><span class="ien">Models reported by the current session's runtime. This is not a provider registry nor a credential check.</span></p>
    <div class="bar-top mb10">
      <button id="refreshCatalog"><span class="ie">Actualizar modelos de la sesión</span><span class="ien">Refresh session models</span></button>
      <span id="catalogRefreshStatus" class="status"></span>
    </div>
    <div class="filters-row mb10">
      <label for="catalogSearch" class="filters-label"><span class="ie">Buscar</span><span class="ien">Search</span></label>
      <input type="text" id="catalogSearch" class="catalog-search-input">
    </div>
    <div id="catalogDiagnostics"></div>
    <div id="catalogMeta" class="note"></div>
    <div class="tablewrap"><table id="catalogTable"></table></div>
  </div>
  <div class="section">
    <h2><span class="ie">Añadir o verificar un proveedor de modelos</span><span class="ien">Add or verify a model provider</span></h2>
    <p class="sub"><span class="ie">En la app de escritorio GitHub Copilot, abre <strong>Settings → Model providers → Add provider</strong>, guarda el proveedor y después selecciona uno de sus modelos en el selector de modelos de la app. Las credenciales del proveedor las gestiona la app. Actualiza este catálogo desde la sesión actual: un proveedor que aparezca en los ajustes de la app pero no aquí no lo expone el RPC de lista de modelos de esta sesión.</span><span class="ien">In the GitHub Copilot desktop app, open <strong>Settings → Model providers → Add provider</strong>, save the provider, then pick one of its models in the app's model picker. The app manages the provider credentials. Refresh this catalog from the current session: a provider that shows up in the app settings but not here is not exposed by this session's model-list RPC.</span></p>
    <p class="sub"><span class="ie">Para la Copilot CLI independiente, configura <code>~/.copilot/providers.json</code> (o la ruta en <code>COPILOT_PROVIDERS_CONFIG</code>) y reinicia la CLI. El archivo de proveedores de la CLI guarda las credenciales en texto plano; mantenlo privado y nunca lo confirmes. Que un proveedor esté registrado y un ID de modelo aparezca en este router no prueba que la sesión actual pueda invocar ese modelo.</span><span class="ien">For the standalone Copilot CLI, configure <code>~/.copilot/providers.json</code> (or the path in <code>COPILOT_PROVIDERS_CONFIG</code>) and restart the CLI. The CLI's providers file stores credentials in plain text; keep it private and never commit it. A provider being registered and a model ID showing up in this router does not prove the current session can invoke that model.</span></p>
    <p class="sub"><span class="ie">Consulta las guías oficiales de GitHub: <a href="https://docs.github.com/en/copilot/how-tos/github-copilot-app/add-llm-models" target="_blank" rel="noreferrer noopener">proveedores en la app de Copilot</a> y <a href="https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models" target="_blank" rel="noreferrer noopener">proveedores en Copilot CLI</a>.</span><span class="ien">See GitHub's official guides: <a href="https://docs.github.com/en/copilot/how-tos/github-copilot-app/add-llm-models" target="_blank" rel="noreferrer noopener">providers in the Copilot app</a> and <a href="https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models" target="_blank" rel="noreferrer noopener">providers in Copilot CLI</a>.</span></p>
  </div>
  <div class="section">
    <h2><span class="ie">Columnas</span><span class="ien">Columns</span></h2>
    <dl class="defs" id="catalogDefs"></dl>
  </div>
    <div class="section">
      <h2><span class="ie">Etiquetas de proveedor</span><span class="ien">Provider labels</span></h2>
      <p class="sub"><span class="ie">Asigna un nombre legible a cada proveedor externo. El ID (UUID o hostname) se usa internamente; la etiqueta es lo que se muestra en la interfaz. Escribe el ID completo del proveedor y el nombre que quieras; pulsa <strong>Agregar</strong> y luego <strong>Guardar y aplicar</strong> para que surta efecto.</span><span class="ien">Give each external provider a readable name. The ID (UUID or hostname) is used internally; the label is what's shown in the UI. Enter the provider's full ID and the name you want; press <strong>Add</strong>, then <strong>Save and apply</strong> for it to take effect.</span></p>
      <div id="providerLabelsEditor"></div>
    </div>
  </section>`;
}

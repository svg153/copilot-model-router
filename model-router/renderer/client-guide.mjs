// Client section "guide tab" (split from renderer.mjs, issue #13).
// Issue #942: this bucket moved out of the eager inline entry into the
// on-demand guide chunk; the loopback server serves this string at
// /panels/guide.js and the eager loader injects it the first time the Guide
// tab activates (same pattern as #920 for health/history).
export const CLIENT_GUIDE = String.raw`// --- guide tab --------------------------------------------------------------

function renderGuide() {
  defs("guideDefs", [
    [L("Enrutado (Routing)", "Routing"), L("Elige modelos para las cuatro etapas del flujo de trabajo (orchestrate, plan, execute, verify) y para los subagentes que lanza el agente principal. Orchestrate prepara la descomposición y los objetivos; Plan detalla la implementación; solo Execute implementa cambios.", "Choose models for the four stages of the workflow (orchestrate, plan, execute, verify) and for the subagents the main agent launches. Orchestrate prepares the decomposition and goals; Plan details the implementation; only Execute implements changes.")],
    [L("Exigencia", "Requirement") + " (modelPolicy)", L("Decide si el modelo fijado es obligatorio (required), una simple sugerencia (preferred) o si no opinas (inherit). Es lo que evita que una llamada suelta se vaya a un modelo caro sin que te enteres.", "Decide whether the pinned model is mandatory (required), a simple suggestion (preferred), or whether you have no opinion (inherit). This is what prevents a loose call from drifting to an expensive model without you noticing.")],
    [L("Esfuerzo", "Effort") + " (effort)", L("Cuánto piensa el modelo antes de contestar. Más esfuerzo resuelve mejor lo difícil y cuesta más por llamada; menos esfuerzo responde antes y gasta menos.", "How much the model thinks before answering. More effort solves hard problems better and costs more per call; less effort answers sooner and spends less.")],
    [L("Catálogo", "Catalog"), L("Los IDs de modelo que reporta el RPC de lista de modelos de esta sesión. Esta lista no inspecciona ajustes ni credenciales del proveedor y no garantiza que la inferencia vaya a funcionar. Incluye fabricante, categoría de precio, contexto y nota de benchmarks públicos cuando están disponibles.", "The model IDs reported by this session's model-list RPC. This list does not inspect the provider's settings or credentials and does not guarantee inference will work. It includes vendor, price category, context, and public benchmark score when available.")],
    [L("Comparativa", "Comparison"), L("La parte educativa: para cada tipo de tarea te dice qué modelo sale mejor y por qué, con las notas públicas de benchmarks y el precio al lado.", "The educational part: for each task type it tells you which model comes out best and why, with the public benchmark scores and price alongside.")],
    ["Benchmark", L("Una prueba estandarizada con la que se mide a los modelos. Ninguno gana en todo: hay quien escribe mejor código y quien razona mejor. Por eso la recomendación cambia según la tarea.", "A standardized test used to measure models. None wins at everything: some write better code and some reason better. That is why the recommendation changes by task.")],
    [L("Fabricante frente a proveedor", "Vendor vs provider"), L("El proveedor es quien te sirve el modelo (GitHub Copilot o tu proveedor externo). El fabricante es quien lo construyó (Anthropic, OpenAI, Alibaba…). Un mismo fabricante puede llegarte por las dos vías.", "The provider is whoever serves you the model (GitHub Copilot or your external provider). The vendor is whoever built it (Anthropic, OpenAI, Alibaba…). The same vendor can reach you through both channels.")],
    [L("Traer tu propia clave", "Bring your own key"), L("Los modelos del proveedor externo se pagan contra tu cuenta de ese proveedor, no contra la cuota de Copilot. Son los que hacen barato el trabajo masivo.", "External provider models are billed against your account with that provider, not against your Copilot quota. They are what makes bulk work cheap.")],
    ["Auto", L("Cuando el agente elige modelo por su cuenta tiende a subir a los grandes. Fijar los subagentes con un modelo barato y exigencia required es lo que corta esa escalada.", "When the agent picks a model on its own it tends to climb to the big ones. Pinning subagents to a cheap model with the required policy is what cuts off that escalation.")],
    [L("Instantánea de datos", "Data snapshot"), L("Un fichero JSON con fabricantes, precios, notas de benchmark y velocidades, generado desde fuentes públicas y actualizado periódicamente por el propio repositorio.", "A JSON file with vendors, prices, benchmark scores, and speeds, generated from public sources and updated periodically by the repository itself.")],
    [L("Filtro por fabricante", "Manufacturer filter"), L("Reduce todo lo que ves a los modelos de un solo fabricante. Al elegir tu proveedor externo, las seis recomendaciones y los subagentes se recalculan usando solo esos modelos: sirve para comprobar qué conviene dentro de lo que ya pagas.", "Reduces everything you see to the models of a single manufacturer. When you choose your external provider, the six recommendations and the subagents are recomputed using only those models: it helps check what is worth it within what you already pay.")],
    [L("Selección de modelos", "Model selection"), L("Puedes quitar modelos concretos de la comparación con un clic. El primer clic deja seleccionados todos y desmarca el que pulsaste, así que se quita de uno en uno. Mientras haya selección manual, todo se calcula con los que queden.", "You can remove specific models from the comparison with a click. The first click selects all and deselects the one you pressed, so they are removed one at a time. While there is a manual selection, everything is computed with the ones that remain.")],
    [L("Solo mis modelos", "Only my models"), L("La tabla de la pestaña Comparativa y el mapa 3D arrancan mostrando solo lo que coincide con tu catálogo, para no perder de vista los tuyos entre los demás. Al desactivarlo aparecen los 88 modelos del ranking público, útiles como referencia aunque no puedas escogerlos.", "The Comparison tab table and the 3D map start showing only what matches your catalog, so you keep yours in sight among the rest. Disabling it shows the 88 models of the public ranking, useful as reference even if you cannot pick them.")],
    [L("Filtros del mapa 3D", "3D map filters"), L("Además de la selección de arriba, el mapa tiene sus propios interruptores: quitar Solo mis modelos, ocultar las notas estimadas, ocultar el carril de las esferas sin precio, y aislar un fabricante pulsando su color en la leyenda.", "Besides the selection above, the map has its own toggles: turn off Only my models, hide estimated scores, hide the lane of unpriced spheres, and isolate a vendor by clicking its color in the legend.")],
    [L("Notas estimadas (~)", "Estimated scores (~)"), L("Si el benchmark no midió tu modelo exacto pero sí variantes de su familia, la nota es la mediana de esas variantes y va marcada con una tilde. Nunca se presenta como una medida directa.", "If the benchmark did not measure your exact model but did measure variants of its family, the score is the median of those variants and is marked with a tilde. It is never presented as a direct measurement.")],
    [L("Diagnóstico", "Troubleshooting"), L("Los fallos más comunes (bloqueo 412 por conflicto de revisión, SSE desconectado, token ausente) tienen pasos de diagnóstico y arreglo en el manual del repositorio. Ábrelo si algo no se comporta como esperas.", "The most common failures (412 lock due to revision conflict, disconnected SSE, missing token) have diagnosis and fix steps in the repository manual. Open it if anything misbehaves."),
      "https://github.com/svg153/copilot-model-router/blob/main/docs/troubleshooting.md"]
  ]);
}

function renderSources() {
  defs("sourceDefs", [
    ["models.dev", L("Catálogo abierto de proveedores y modelos. Aporta fabricante, precios, contexto, capacidades y pesos abiertos. Licencia MIT. Mantenido por el proyecto anomalyco (antes sst).", "Open catalog of providers and models. Provides vendor, prices, context, capabilities, and open weights. MIT license. Maintained by the anomalyco project (formerly sst)."),
      "https://github.com/anomalyco/models.dev"],
    ["chinese-llm-benchmark", L("Repositorio público con clasificaciones por capacidad: razonamiento, código, uso de herramientas, terminal, medicina, derecho, finanzas… De aquí salen todas las notas de benchmark. Es el trabajo de jeinlee1991 y colaboradores; el repositorio no declara una licencia explícita, así que solo se reproducen las puntuaciones numéricas ya publicadas, sin copiar su código ni su texto.", "Public repository with rankings by capability: reasoning, code, tool use, terminal, medicine, law, finance… All benchmark scores come from here. It is the work of jeinlee1991 and collaborators; the repository does not declare an explicit license, so only the already-published numeric scores are reproduced, without copying its code or text."),
      "https://github.com/jeinlee1991/chinese-llm-benchmark"],
    ["showdown", L("Comparativa pública de velocidad y latencia, usada además para contrastar precios y completar huecos. Licencia AGPL-3.0. De aquí solo se extraen los valores numéricos de velocidad; no se reutiliza su código.", "Public comparison of speed and latency, also used to cross-check prices and fill gaps. AGPL-3.0 license. Only the numeric speed values are extracted from here; its code is not reused."),
      "https://github.com/verseles/showdown"],
    ["three.js", L("Biblioteca con la que se dibuja la pestaña 3D. Se incluye empaquetada dentro de la extensión, así que el panel funciona sin conexión. Licencia MIT.", "Library used to draw the 3D tab. It is bundled inside the extension, so the panel works offline. MIT license."),
      "https://github.com/mrdoob/three.js"],
    [L("Instantánea", "Snapshot"), L("Las tres fuentes de datos se cruzan en un único JSON que se descarga el propio panel. Si no hay conexión, se usa la copia incluida con la extensión.", "The three data sources are crossed into a single JSON that the panel itself downloads. If there is no connection, the copy bundled with the extension is used.")],
    [L("Actualización automática", "Automatic updates"), L("Un flujo de trabajo del repositorio regenera la instantánea cada semana y la publica, así que el panel no tiene que mantener ninguna lista a mano.", "A repository workflow regenerates the snapshot every week and publishes it, so the panel does not have to maintain any list by hand.")],
    [L("~ (nota estimada)", "~ (estimated score)"), L("Cuando el benchmark no midió ese modelo exacto pero sí variantes de su misma familia, se muestra la mediana de esas variantes marcada con una tilde. Es una estimación, no una medida directa, y el panel lo dice explícitamente en lugar de dejarlo pasar por un dato real.", "When the benchmark did not measure that exact model but did measure variants of its same family, the median of those variants is shown marked with a tilde. It is an estimate, not a direct measurement, and the panel says so explicitly instead of letting it pass for real data.")],
    [L("Sin precio público", "No public price"), L("Algunos modelos medidos no publican tarifa. No se pueden colocar en un eje de precio, así que la tabla los deja sin coste y el 3D los dibuja huecos en un carril aparte.", "Some measured models do not publish a rate. They cannot be placed on a price axis, so the table leaves them without cost and the 3D draws them hollow in a separate lane.")]
  ]);
  var parts = [];
  if (benchMeta && benchMeta.generatedAt) parts.push(L("Instantánea actual: ", "Current snapshot: ") + benchMeta.generatedAt.slice(0, 10) + ".");
  parts.push(benchSource === "downloaded" ? L("Se está usando la versión descargada del repositorio.", "The downloaded repository version is being used.") : benchSource === "bundled" ? L("Se está usando la copia incluida con la extensión.", "The copy bundled with the extension is being used.") : L("No se ha podido cargar ninguna instantánea.", "No snapshot could be loaded."));
  if (repoUrl) parts.push(L("Repositorio del panel: ", "Panel repository: ") + repoUrl);
  document.getElementById("sourceMeta").textContent = parts.join(" ");
}

// Issue #896: playground tab — dry-run simulation of a routing decision.
// El servidor calcula la decisión (GET /routers/playground); aquí solo hay DOM
// puro (el/clear/textContent, cero innerHTML) y el texto localizado via L().

function renderPlaygroundRouters() {
  var host = clear("pgRouter");
  if (!host) return;
  host.append(el("option", { value: "", text: L("Router activo (o el único guardado)", "Active router (or the only saved one)") }));
  (routers || []).forEach(function (router) {
    var label = router && router.displayName ? router.name + " — " + router.displayName : String((router && router.name) || "");
    host.append(el("option", { value: String((router && router.name) || ""), text: label }));
  });
}

function runPlayground() {
  var status = document.getElementById("pgStatus");
  var host = clear("pgResult");
  var promptNode = document.getElementById("pgPrompt");
  var routerNode = document.getElementById("pgRouter");
  if (!status || !host) return;
  var prompt = promptNode ? String(promptNode.value || "").trim() : "";
  var name = routerNode ? String(routerNode.value || "") : "";
  status.textContent = L("Simulando…", "Simulating…");
  status.dataset.tone = "";
  var path = "/routers/playground?prompt=" + encodeURIComponent(prompt);
  if (name) path += "&router=" + encodeURIComponent(name);
  fetchWithTimeout(path)
    .then(function (response) {
      return response.json().catch(function () { return null; }).then(function (payload) {
        return { response: response, payload: payload };
      });
    })
    .then(function (result) {
      if (!result.response.ok) {
        var error = new Error("HTTP " + result.response.status);
        error.status = result.response.status;
        if (result.payload && typeof result.payload.error === "string") {
          error.serverError = result.payload.error;
        }
        // Issue #666: código estable del servidor; errorCodeDetail lo traduce.
        if (result.payload && typeof result.payload.code === "string") { error.code = result.payload.code; }
        throw error;
      }
      var payload = result.payload || {};
      var rows = [
        [L("Router", "Router"), payload.router],
        [L("Ruta", "Route"), payload.route],
        [L("Modelo", "Model"), payload.model],
        [L("Esfuerzo", "Effort"), payload.effort],
        [L("Motivo", "Reason"), payload.reason]
      ];
      rows.forEach(function (row) {
        host.append(el("dt", { text: row[0] }));
        host.append(el("dd", { text: row[1] === null || row[1] === undefined ? "—" : String(row[1]) }));
      });
      status.textContent = L("Simulación lista: nada se ejecutó ni se guardó.", "Simulation ready: nothing ran or was saved.");
      status.dataset.tone = "ok";
    })
    .catch(function (error) {
      status.textContent = friendlyError(error);
      status.dataset.tone = "err";
    });
}

// Issue #993 (wave 5): el grupo de controles recibe su nombre cuando el chunk
// llega (el role=group viene del markup estático; el nombre es bilingüe vía L()).
var pgControlsNode = document.getElementById("pgControls");
if (pgControlsNode) {
  pgControlsNode.setAttribute("aria-label", L("Simulación en seco del router",
    "Dry-run router simulation"));
}

document.getElementById("pgRun").addEventListener("click", function () { runPlayground(); });

// Issue #737: guide tablist keyboard navigation — begin #737 block
function activateGuideTab(name) {
  document.querySelectorAll("#guideTabs button").forEach(function (button) {
    var selected = button.dataset.guideTab === name;
    button.setAttribute("aria-selected", String(selected));
    button.setAttribute("tabindex", selected ? "0" : "-1");
  });
  document.querySelectorAll("#guideTabs [role=tabpanel]").forEach(function (panel) {
    var active = panel.id === "guide-panel-" + name;
    panel.hidden = !active;
    panel.dataset.active = String(active);
  });
}

document.getElementById("guideTabs").addEventListener("click", function (event) {
  var button = event.target.closest("button[data-guide-tab]");
  if (button) activateGuideTab(button.dataset.guideTab);
});

document.getElementById("guideTabs").addEventListener("keydown", function (event) {
  var key = event.key;
  if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End" && key !== "Enter" && key !== " ") return;
  var buttons = document.querySelectorAll("#guideTabs button");
  if (!buttons.length) return;
  var current = -1;
  var i;
  for (i = 0; i < buttons.length; i++) {
    if (buttons[i] === document.activeElement) { current = i; break; }
  }
  if (current === -1) {
    for (i = 0; i < buttons.length; i++) {
      if (buttons[i].getAttribute("aria-selected") === "true") { current = i; break; }
    }
  }
  if (current === -1) current = 0;
  var next;
  if (key === "ArrowRight") next = (current + 1) % buttons.length;
  else if (key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
  else if (key === "Home") next = 0;
  else if (key === "End") next = buttons.length - 1;
  else next = current;
  event.preventDefault();
  activateGuideTab(buttons[next].dataset.guideTab);
  buttons[next].focus();
});
// Issue #737: end #737 block
`;

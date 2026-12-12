// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: this module was split per panel; body-strings.mjs re-exports it.
// Benchmarks tab.

/** The benchmarks tab. */
export function benchHtml() {
    return `<section class="panel" data-panel="bench" id="panel-bench" role="tabpanel" aria-labelledby="tab-bench">
  <div class="section">
    <h2><span class="ie">Qué modelo conviene para cada tarea</span><span class="ien">Which model fits each task</span></h2>
    <p class="sub"><span class="ie">La recomendación combina <strong>calidad</strong> (notas de benchmarks públicos), <strong>coste</strong> y <strong>velocidad</strong>, con un peso distinto según lo que haga el subagente. No hay una sola respuesta correcta: hay una respuesta correcta para cada tipo de trabajo.</span><span class="ien">The recommendation combines <strong>quality</strong> (public benchmark scores), <strong>cost</strong>, and <strong>speed</strong>, weighted differently depending on what the subagent does. There is no single right answer: there's a right answer for each type of work.</span></p>
    <p class="sub"><span class="ie">La puntuación de <strong>encaje</strong> va de 0 a 100 y se lee así: la calidad se mide solo con los benchmarks que de verdad evaluan esa tarea (por ejemplo <code>coding</code> para revisar código), y se compara contra los 88 modelos del ranking público para que 100 sea el mejor medido y 0 el peor. El coste y la velocidad entran con el peso que indique cada tarjeta. Los modelos que <strong>no</strong> aparecen en ningún benchmark reciben la media de los medidos en lugar de una ventaja: antes un modelo sin datos ganaba por barato, lo cual no era información, era ruido. Cuando el ganador no tiene datos se avisa en la propia tarjeta.</span><span class="ien">The <strong>fit</strong> score runs from 0 to 100 and reads like this: quality is measured only against the benchmarks that actually evaluate that task (for example <code>coding</code> for code review), and compared against the 88 models in the public ranking so that 100 is the best measured and 0 the worst. Cost and speed enter with the weight each card indicates. Models that do <strong>not</strong> appear in any benchmark get the average of the measured ones instead of an advantage: before, a model without data won just for being cheap, which wasn't information, it was noise. When the winner has no data, the card itself warns about it.</span></p>
    <div class="filters">
      <div class="filters-row">
        <span class="filters-label"><span class="ie">Fabricante</span><span class="ien">Manufacturer</span></span>
        <span id="providerFilter"></span>
      </div>
      <div class="filters-row">
        <span class="filters-label"><span class="ie">Modelos</span><span class="ien">Models</span></span>
        <span id="modelFilter"></span>
      </div>
      <div class="filters-row">
        <span class="filters-label"><span class="ie">Atajos</span><span class="ien">Shortcuts</span></span>
        <span id="filterActions"></span>
      </div>
      <div class="note m0" id="filterNote"></div>
    </div>

    <div class="cards" id="recs"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Perfil del modelo seleccionado</span><span class="ien">Selected model profile</span></h2>
    <p class="sub" id="profileSub"><span class="ie">Haz clic en cualquier fila de la tabla de abajo para ver su perfil.</span><span class="ien">Click any row in the table below to see its profile.</span></p>
    <div id="profile"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Coste estimado por modelo y router</span><span class="ien">Estimated cost per model and router</span></h2>
    <p class="sub"><span class="ie">Indica los tokens de entrada y salida de una sesión y el panel calcula el coste con los precios del catálogo (tarifa por 1M de tokens). Si un modelo no publica un precio completo, se muestra «n/a» en vez de un cálculo parcial. Cada router suma sus modelos únicos como agregado simple.</span><span class="ien">Enter the input and output tokens of a session and the panel calculates the cost using catalog prices (rate per 1M tokens). If a model does not publish a complete price, «n/a» is shown instead of a partial calculation. Each router sums its unique models as a simple aggregate.</span></p>
    <div id="costEstimate"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Coste frente a calidad</span><span class="ien">Cost vs quality</span></h2>
    <p class="sub"><span class="ie">Cada punto es un modelo. Cuanto más a la izquierda, más barato; cuanto más arriba, mejor nota global. Lo ideal está arriba a la izquierda: bueno y barato.</span><span class="ien">Each dot is a model. The further left, the cheaper; the further up, the better the overall score. Ideal is top-left: good and cheap.</span></p>
    <div class="scrollx"><div id="scatter"></div></div>
    <div class="legend" id="scatterLegend"></div>
    <div class="note"><span class="ie">En los modelos del plan de Copilot el precio que se muestra es el <strong>precio de referencia de la API</strong>, no lo que te cobra tu suscripción. Para esos modelos lo que cuenta de verdad es su categoría de precio (<span class="mono">bajo</span>, <span class="mono">medio</span>, <span class="mono">alto</span>), que sí es la que consume tu cuota.</span><span class="ien">For Copilot plan models, the price shown is the <strong>API reference price</strong>, not what your subscription charges. For those models what really counts is their price tier (<span class="mono">low</span>, <span class="mono">medium</span>, <span class="mono">high</span>), which is what consumes your quota.</span></div>
  </div>

  <div class="section">
    <h2><span class="ie">Tabla completa de benchmarks</span><span class="ien">Full benchmarks table</span></h2>
    <p class="sub" id="benchSub"><span class="ie">Haz clic en una cabecera para ordenar.</span><span class="ien">Click a header to sort.</span></p>
    <div class="tablewrap"><table id="benchTable"></table></div>
    <div class="note" id="benchMeta"></div>
  </div>

  <div class="section">
    <h2><span class="ie">Comparar modelos (coste/latencia)</span><span class="ien">Compare models (cost/latency)</span></h2>
    <p class="sub"><span class="ie">Todos los modelos del catálogo en una sola tabla, con su coste de catálogo (tarifa por 1M de tokens) y la latencia medida por la sonda opcional de failover. Haz clic en una cabecera para ordenar; «n/d» indica datos ausentes (la latencia requiere activar la sonda).</span><span class="ien">Every catalog model in one table, with its catalog price (rate per 1M tokens) and the latency measured by the optional failover probe. Click a header to sort; «n/d» marks missing data (latency requires the probe to be enabled).</span></p>
    <div class="tablewrap" id="compareWrap" hidden><table id="compareTable"></table></div>
    <div class="note" id="compareMeta" role="status" hidden></div>
  </div>
</section>`;
}

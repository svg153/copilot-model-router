// i18n HTML of each section of the canvas body (issue #460, split verbatim from
// body.mjs). One function per section; every visible string is a pair of
// <span class="ie"> (Spanish) and <span class="ien"> (English), switched by the
// language toggle. body.mjs joins the sections in tab order.
// Issue #965: this module was split per panel; body-strings.mjs re-exports it.
// 3D map tab.

/** The 3D map tab. */
export function sceneHtml() {
    return `<section class="panel" data-panel="scene" id="panel-scene" role="tabpanel" aria-labelledby="tab-scene">
  <div class="section">
    <h2><span class="ie">Mapa 3D del panorama</span><span class="ien">3D overview map</span></h2>
    <p class="sub"><span class="ie">Arrastra para girar, usa la rueda para acercarte y pasa el ratón por encima de una esfera para ver el modelo. Es la misma información que la pestaña Comparativa, pero vista como un terreno: se entiende de un vistazo dónde está la frontera buena y barata. Arranca mostrando solo los modelos que puedes elegir, igual que la tabla.</span><span class="ien">Drag to rotate, use the wheel to zoom, and hover over a sphere to see the model. It's the same information as the Benchmarks tab, but seen as a terrain: you can tell at a glance where the good-and-cheap frontier is. It starts showing only the models you can choose, just like the table.</span></p>
    <div class="bar-top mb10">
      <button id="sceneReset"><span class="ie">Reencuadrar</span><span class="ien">Re-frame</span></button>
      <button id="sceneSpin" aria-pressed="false"><span class="ie">Girar solo</span><span class="ien">Spin only</span></button>
      <button id="sceneMine" class="toggle" aria-pressed="true"><span class="ie">Solo mis modelos</span><span class="ien">Only my models</span></button>
      <button id="sceneEstimated" class="toggle" aria-pressed="true"><span class="ie">Con estimadas (~)</span><span class="ien">With estimates (~)</span></button>
      <button id="sceneUnpriced" class="toggle" aria-pressed="true"><span class="ie">Con esferas sin precio</span><span class="ien">With unpriced spheres</span></button>
      <span id="sceneStatus" class="status"></span>
    </div>
    <div class="scene" id="scene3d"><div class="tip" id="sceneTip"></div></div>
    <div class="axis-key" id="sceneAxes"></div>
    <div class="legend" id="sceneLegend"></div>
    <dl class="defs">
      <dt><span class="ie">Eje horizontal (x)</span><span class="ien">Horizontal axis (x)</span></dt>
      <dd><span class="ie">Precio. A la izquierda lo barato, a la derecha lo caro. La escala es logarítmica, porque las diferencias de precio son enormes. Se marca en <b>ámbar</b>.</span><span class="ien">Price. Cheap on the left, expensive on the right. The scale is logarithmic, because price differences are huge. Marked in <b>amber</b>.</span></dd>
      <dt><span class="ie">Eje vertical (y)</span><span class="ien">Vertical axis (y)</span></dt>
      <dd><span class="ie">Nota global del benchmark. Arriba los mejores. Se marca en <b>verde</b>.</span><span class="ien">Overall benchmark score. Best at the top. Marked in <b>green</b>.</span></dd>
      <dt><span class="ie">Profundidad (z)</span><span class="ien">Depth (z)</span></dt>
      <dd><span class="ie">Velocidad de salida, en tokens por segundo. Delante lo rápido, detrás lo lento. Se marca en <b>azul</b>.</span><span class="ien">Output speed, in tokens per second. Fast at the front, slow at the back. Marked in <b>blue</b>.</span></dd>
      <dt><span class="ie">Marco de referencia</span><span class="ien">Reference frame</span></dt>
      <dd><span class="ie">La caja, la rejilla del suelo y las tres flechas giran junto con las esferas, y los rótulos de los extremos siempre miran a la cámara. Así no pierdes la orientación por mucho que gires: cada flecha lleva escrito qué mide y en qué sentido crece, con los valores en los dos extremos.</span><span class="ien">The box, the floor grid, and the three arrows rotate together with the spheres, and the end labels always face the camera. That way you don't lose orientation no matter how much you rotate: each arrow is labeled with what it measures and which direction it grows, with values at both ends.</span></dd>
      <dt><span class="ie">Tamaño de la esfera</span><span class="ien">Sphere size</span></dt>
      <dd><span class="ie">Nota global: cuanto más grande, mejor.</span><span class="ien">Overall score: the bigger, the better.</span></dd>
      <dt><span class="ie">Color</span><span class="ien">Color</span></dt>
      <dd><span class="ie">Fabricante. Un halo marca los modelos que lista el RPC en vivo de esta sesión; no confirma credenciales ni una inferencia con éxito.</span><span class="ien">Manufacturer. A halo marks the models listed by this session's live RPC; it doesn't confirm credentials or a successful inference.</span></dd>
      <dt><span class="ie">Filtros del mapa</span><span class="ien">Map filters</span></dt>
      <dd><span class="ie"><b>Solo mis modelos</b> arranca activado y deja en pantalla únicamente los modelos que puedes elegir, igual que la tabla de la pestaña Comparativa; al quitarlo aparece todo el campo público para comparar. <b>Con estimadas (~)</b> muestra u oculta las esferas cuya nota se dedujo de otras variantes de su familia en vez de medirse directamente. <b>Con esferas sin precio</b> muestra u oculta el carril de la derecha. Los botones de color de la leyenda filtran por fabricante: el primero que pulsas aísla ese fabricante y el botón <b>Todos los fabricantes</b> lo deshace. El filtro de fabricante y modelos de la pestaña Enrutado se aplica encima, pero no borra esferas: atenúa las que quedan fuera, para que el terreno siga siendo comparable.</span><span class="ien"><b>Only my models</b> starts enabled and keeps only the models you can choose on screen, just like the Benchmarks tab table; turning it off reveals the whole public field for comparison. <b>With estimates (~)</b> shows or hides the spheres whose score was inferred from other variants in their family rather than measured directly. <b>With unpriced spheres</b> shows or hides the right-hand lane. The colored legend buttons filter by manufacturer: the first one you click isolates that manufacturer, and the <b>All manufacturers</b> button undoes it. The manufacturer and models filter from the Routing tab applies on top, but doesn't remove spheres: it dims the ones left out, so the terrain stays comparable.</span></dd>
      <dt><span class="ie">Esferas huecas</span><span class="ien">Hollow spheres</span></dt>
      <dd><span class="ie">Modelos que el benchmark público midió pero para los que no hay precio público. No pueden colocarse en un eje de precio, así que van en su propio carril, a la derecha de la caja, con una línea discontinua y el rótulo <b>sin precio público</b>. Se dibujan huecas para que nunca se lean como el modelo más caro.</span><span class="ien">Models the public benchmark measured but for which there is no public price. They can't be placed on a price axis, so they go in their own lane, to the right of the box, with a dashed line and the <b>no public price</b> label. They're drawn hollow so they're never read as the most expensive model.</span></dd>
    </dl>
  </div>
</section>`;
}

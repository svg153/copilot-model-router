# Session catalog UI / Interfaz del catálogo de sesión

> Bilingual reference (ES/EN) split out of the README by issue #337.
> How the session catalog renders the data it is given: the vendor/price/benchmark cascade, the per-role recommendation score, the vendor filter and the 3D tab.
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337.
> Cómo representa el catálogo de sesión los datos que recibe: la cascada de fabricante, precio y benchmarks, la recomendación por rol, el filtro por fabricante y la pestaña 3D.

---

## 1. Vendor, price and benchmark notes / Fabricante, precio y notas de benchmark

The runtime does not always say who manufactures a model, and it publishes no quality
notes. Those values are resolved in a cascade, from most to least reliable:

1. **Runtime** — if the model carries its own vendor, that one is used.
2. **Public snapshot** (`model-router/data/models-enriched.json`) — matched by normalized
   id (`glm5.3-flash` → `glm53flash`), with `aliases` for alternative names.
3. **Family** — if the exact id is missing, it searches by prefix **only downwards**
   (`qwen3.6` → `qwen3.6-*`, never `qwen3.8-flash`) and only accepts the fields where
   **all** candidates agree, so no price is invented.
4. **Heuristic over the id** — last resort: `glm` → Z.ai, `mimo` → Xiaomi,
   `deepseek` → DeepSeek, `kimi`/`moonshot` → Moonshot AI, `hydrafusion` → Microsoft, etc.
   The matching is by **anchored segment prefix** (not substring) and lives in a single
   shared module, `model-router/vendor-hints.mjs`, used by both the runtime and the
   snapshot: `dolphin-7b` no longer confuses Microsoft with "phi", and `mai-code-2` does
   resolve to Microsoft.

Copilot models that are not public (`hydrafusion`, `hy4-flash`, `qwen3.6`, `gemma4`,
`mai-code-*`) appear in no open source. For them the snapshot includes **curated**
entries (`CURATED_OVERRIDES` in `scripts/build-data.mjs`) with their verified vendor; the
panel shows their origin as «snapshot (curado)». Curated entries only carry verifiable
data: benchmarks and prices are never invented, so their card still says «sin datos» for
the figures (apart from the family estimate already labelled as such), but with the
correct vendor.

El runtime no siempre dice quién fabrica un modelo, y no publica notas de calidad. Esos
datos se resuelven en cascada, de más fiable a menos:

1. **Runtime** — si el modelo trae fabricante propio, se usa ese.
2. **Instantánea pública** (`model-router/data/models-enriched.json`) — cruce por id
   normalizado (`glm5.3-flash` → `glm53flash`), con `aliases` para los nombres alternativos.
3. **Familia** — si el id exacto no está, se busca por prefijo **solo hacia abajo**
   (`qwen3.6` → `qwen3.6-*`, nunca `qwen3.8-flash`) y solo se aceptan los campos en los que
   **todos** los candidatos coinciden, para no inventar un precio.
4. **Heurística sobre el id** — último recurso: `glm` → Z.ai, `mimo` → Xiaomi,
   `deepseek` → DeepSeek, `kimi`/`moonshot` → Moonshot AI, `hydrafusion` → Microsoft, etc.
   El matching es por **prefijo de segmento anclado** (no por substring) y vive en un único
   módulo compartido, `model-router/vendor-hints.mjs`, usado tanto por el runtime como por la
   instantánea: `dolphin-7b` ya no confunde a Microsoft con "phi", `mai-code-2` sí resuelve a
   Microsoft.

Los modelos de Copilot que no son públicos (`hydrafusion`, `hy4-flash`, `qwen3.6`,
`gemma4`, `mai-code-*`) no aparecen en ninguna fuente abierta. Para ellos la
instantánea incluye entradas **curadas** (`CURATED_OVERRIDES` en
`scripts/build-data.mjs`) con su fabricante verificado; el panel muestra su origen
como «snapshot (curado)». Las entradas curadas solo llevan datos verificables:
nunca se inventan benchmarks ni precios, así que su tarjeta sigue diciendo
«sin datos» para las cifras (salvo la estimación de familia ya etiquetada como
tal), pero con el fabricante correcto.

## 2. How the recommendation is computed / Cómo se calcula la recomendación

Each role (`explore`, `task`, `code-review`, `research`, `security-review`) has its own
benchmarks and its own weights. Quality is normalized **per benchmark** against the 70
models of the public ranking, so 100 is the best measured and 0 the worst, and a model is
only compared with others that report the same metric. Cost enters as a plan price
category (or as API price for your own-key models) and speed as tokens per second.

A model without benchmarks gets **no** advantage: it is assigned the average of the
measured ones, and the card says so. Without that, any cheap model with no data won every
recommendation simply because nothing penalized it.

Cada rol (`explore`, `task`, `code-review`, `research`, `security-review`) tiene sus
propios benchmarks y sus propios pesos. La calidad se normaliza **por benchmark** contra
los 70 modelos del ranking público, así que 100 es el mejor medido y 0 el peor, y un
modelo solo se compara con otros que reportan la misma métrica. El coste entra como
categoría de precio del plan (o como precio de API en los modelos de clave propia) y la
velocidad como tokens por segundo.

Un modelo sin benchmarks **no** recibe una ventaja: se le asigna la media de los medidos,
y la tarjeta lo avisa. Sin eso, cualquier modelo barato sin datos ganaba todas las
recomendaciones por el simple hecho de no tener nada que lo penalizara.

## 3. Vendor filter and model selection / Filtro por fabricante y selección de modelos

The **Comparative** tab has a filter bar that affects the six recommendation cards, the
chart, the table and the 3D legend:

| Control | Effect |
| --- | --- |
| **Vendor** | Keeps only that vendor's models. It answers the question *"with what I already pay for, what suits me best for each task?"*. |
| **Models** | Pressing a model removes it from the list; the first click seeds the selection with everything visible, so **you uncheck what you do not want** instead of ending up with a single one. |
| **None** | Empties the selection and the cards are left without a recommendation. |
| **Only my models** | **On by default.** Affects the **table and the 3D map**: both start showing only the models that match your catalog, so you do not lose yours among the 88 of the public ranking. Turning it off shows them all, as a reference. |
| **Clear filters** | Returns to the 37 models of the catalog and re-enables *Only my models* and the three 3D map filters. |

When a filter is active, a notice appears over the routing panel, so a filtered
recommendation is not confused with the global one. Quality notes keep being normalized
against the 70 models of the public ranking: the filter changes **which** models compete,
not the scale.

La pestaña **Comparativa** tiene una barra de filtros que afecta a las seis tarjetas de
recomendación, al gráfico, a la tabla y a la leyenda del 3D:

| Control | Efecto |
| --- | --- |
| **Fabricante** | Deja solo los modelos de ese fabricante. Sirve para responder a la pregunta *"con lo que ya pago, ¿qué me conviene para cada tarea?"*. |
| **Modelos** | Al pulsar un modelo se quita de la lista; el primer clic siembra la selección con todo lo visible, así que **desmarcas lo que no quieres** en lugar de quedarte con uno solo. |
| **Ninguno** | Vacía la selección y las tarjetas quedan sin recomendación. |
| **Solo mis modelos** | **Activado por defecto.** Afecta a la **tabla y al mapa 3D**: ambos arrancan mostrando solo los modelos que coinciden con tu catálogo, para no perder de vista los tuyos entre los 88 del ranking público. Al desactivarlo aparecen todos, como referencia. |
| **Quitar filtros** | Vuelve a los 37 modelos del catálogo y reactiva *Solo mis modelos* y los tres filtros del mapa 3D. |

Cuando hay un filtro activo aparece un aviso sobre el panel de enrutado, para que no se
confunda una recomendación filtrada con la recomendación global. Las notas de calidad se
siguen normalizando contra los 70 modelos del ranking público: el filtro cambia **qué**
modelos compiten, no la escala.

## 4. The 3D tab / Pestaña 3D

Each measured model is a sphere: **X** is price on a logarithmic scale, **Y** the overall
score and **Z** the speed in tokens per second. Colour is the vendor, size is the overall
score, and spheres with a **halo** are the models listed by this session's runtime RPC.
The halo does not verify credentials nor guarantee that an inference will work. Models
excluded by the filter above are dimmed.

The map **starts showing only the models you can actually pick**, just like the table: 23
spheres out of the 87 possible. To see the full public field, turn off
**Only my models**. It also has three filters of its own:

| Control | Effect |
| --- | --- |
| **Only my models** | The same switch as in the table. When on, the map is limited to the models of your catalog. |
| **With estimates (~)** | Includes or excludes the spheres whose score is a family estimate rather than a direct measurement. |
| **With hollow (price-less) spheres** | Includes or excludes the hollow spheres of the price-less lane. |
| **Vendor (legend)** | Each colour in the legend is a button. The first click isolates that vendor — leaving the others out — and the **All vendors** button that then appears undoes it. |

The status line summarizes what you are looking at: how many spheres there are, how many
carry a halo, how many are dimmed by the filter above and how many sit in the price-less
lane.

So that rotating the scene never leaves you without references, the map carries a fixed
**reference frame**: a box wrapping the data, a floor grid, three axis arrows and nine
labels that always face the camera with the value of each end. **Recenter** returns to the
initial view and **Rotate only** spins automatically.

Models **with no public price** are drawn **hollow** (edges only, semi-transparent) in a
separate dashed lane, labelled *sin precio público*, off the X axis. Previously they piled
up at the right end and looked like the most expensive ones in the chart. The status line
reports how many there are.

Cada modelo medido es una esfera: **X** es el precio en escala logarítmica, **Y** la nota
global y **Z** la velocidad en tokens por segundo. El color es el fabricante, el tamaño
la nota global, y las esferas con **halo** son los modelos listados por el RPC del runtime
de esta sesión. El halo no verifica credenciales ni garantiza que una inferencia funcione.
Los que quedan fuera del filtro de arriba se atenúan.

El mapa **arranca mostrando solo los modelos que puedes elegir**, igual que la tabla: son
23 esferas de las 87 posibles. Si quieres ver el campo público completo, desactiva
**Solo mis modelos**. Además tiene tres filtros propios:

| Control | Efecto |
| --- | --- |
| **Solo mis modelos** | El mismo interruptor que en la tabla. Activado, el mapa se limita a los modelos de tu catálogo. |
| **Con estimadas (~)** | Incluye o excluye las esferas cuya nota es una estimación por familia, no una medida directa. |
| **Con esferas sin precio** | Incluye o excluye las esferas huecas del carril sin precio. |
| **Fabricante (leyenda)** | Cada color de la leyenda es un botón. El primer clic aísla ese fabricante —deja los demás fuera— y el botón **Todos los fabricantes** que aparece entonces lo deshace. |

La línea de estado resume qué estás viendo: cuántas esferas hay, cuántas llevan halo,
cuántas quedan atenuadas por el filtro de arriba y cuántas están en el carril sin precio.

Para que girar la escena no te deje sin referencias, el mapa lleva un **marco de
referencia** fijo: una caja que envuelve los datos, una rejilla en el suelo, tres flechas
de eje y nueve etiquetas que siempre miran a la cámara con el valor de cada extremo.
**Reencuadrar** vuelve a la vista inicial y **Girar solo** rota automáticamente.

Los modelos **sin precio público** se dibujan **huecos** (solo aristas, semitransparentes)
en un carril discontinuo aparte, rotulado *sin precio público*, fuera del eje X. Antes se
apilaban en el extremo derecho y parecían los más caros del gráfico. La línea de estado
indica cuántos son.

## 5. Estimated cost per model and router / Coste estimado por modelo y router

The **Comparativa** tab carries an estimated-cost section (issue #669, inspired by the
OpenRouter spending view). You enter the input and output tokens of a session and the
panel multiplies them by the catalog prices (rate per 1M tokens from
`model-router/data/models-enriched.json`):

- **Per model**: pick any catalog model and see the estimated input, output and total
  cost for the entered tokens.
- **Per router**: each saved router lists its unique models with their estimated cost
  and a simple sum as the router total. Session-level totals are not available in the
  panel, so the estimate degrades to per-router aggregation.
- **Missing or incomplete prices** (no `cost.input`/`cost.output` in the snapshot)
  show **«n/a»** instead of a partially wrong calculation — including the router total,
  which stays «n/a» when any of its models lacks a complete price.

La pestaña **Comparativa** lleva una sección de coste estimado (issue #669, inspirada en
la vista de gasto de OpenRouter). Indica los tokens de entrada y salida de una sesión
y el panel los multiplica por los precios del catálogo (tarifa por 1M de tokens de
`model-router/data/models-enriched.json`):

- **Por modelo**: elige cualquier modelo del catálogo y ve el coste estimado de entrada,
  salida y total para los tokens indicados.
- **Por router**: cada router guardado lista sus modelos únicos con su coste estimado y
  una suma simple como total del router. Los totales por sesión no están disponibles en
  el panel, así que el cálculo degrada a agregado por router.
- **Precios ausentes o incompletos** (sin `cost.input`/`cost.output` en la
  instantánea) muestran **«n/a»** en vez de un cálculo parcial incorrecto — el total del
  router también se queda en «n/a» si algún modelo no publica precio completo.

## 6. Responsive breakpoints / Puntos de ruptura responsivos

The panel renders inside VS Code webviews that can be very narrow (side bars,
small windows). One width breakpoint keeps the tab panels usable below it:

| Breakpoint | Effect |
| --- | --- |
| **≤ 720px** | **Routers**: each label/control row (the fixed `120px` grids) stacks into a single column, so labels sit above their controls. **Comparativa**: the recommendation cards collapse to one column and the full benchmarks table keeps a `640px` minimum width, so `.tablewrap` scrolls it horizontally instead of squashing columns. |
| **≥ 721px (desktop)** | No change: the tab bars, cards and tables render exactly as before (pinned by the golden `styles.css`). `max-width: 720px` is inclusive, so exactly 720px still uses the stacked layout. |

The rules live in the `@media (max-width: 720px)` block at the end of
`model-router/renderer/styles-constants.mjs` and are scoped to `#panel-routers`
and `#panel-bench` — the stacking never leaks to the Routing, Catalog or 3D tabs.
`model-router/test/responsive-styles.test.mjs` pins this contract and
`renderer-golden.test.mjs` pins the bytes.

El panel se renderiza dentro de webviews de VS Code que pueden ser muy estrechos
(barras laterales, ventanas pequeñas). Un único punto de ruptura de ancho mantiene
usables los paneles por debajo de él:

| Punto de ruptura | Efecto |
| --- | --- |
| **≤ 720px** | **Routers**: cada fila etiqueta/control (las rejillas fijas de `120px`) se apila en una sola columna, de modo que las etiquetas quedan encima de sus controles. **Comparativa**: las tarjetas de recomendación colapsan a una columna y la tabla completa de benchmarks mantiene un ancho mínimo de `640px`, así que `.tablewrap` la desplaza horizontalmente en lugar de aplastar columnas. |
| **≥ 721px (escritorio)** | Sin cambios: las barras de pestañas, las tarjetas y las tablas se renderizan exactamente igual que antes (fijado por el golden `styles.css`). `max-width: 720px` es inclusivo, así que en exactamente 720px sigue aplicándose el apilado. |

Las reglas viven en el bloque `@media (max-width: 720px)` al final de
`model-router/renderer/styles-constants.mjs` y están acotadas a `#panel-routers`
y `#panel-bench` — el apilado nunca se filtra a las pestañas Enrutado, Catálogo ni 3D.
`model-router/test/responsive-styles.test.mjs` fija este contrato y
`renderer-golden.test.mjs` fija los bytes.

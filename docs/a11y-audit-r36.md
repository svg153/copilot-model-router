# Auditoría de accesibilidad — round 36 (issue #917)

Alcance: `model-router/renderer/` sobre `origin/main` (6ff125e). Superficies auditadas:
panel Catálogo/proveedores, estimación de coste, panel Bench (incluido el scatter SVG),
shell estático (`body-strings.mjs`), modales y componentes compartidos. Criterios
referenciados: WCAG 2.1 AA (aproximación práctica).

Metodología: lectura línea a línea de los módulos del renderer + búsqueda sistemática de
`el("input"…)`, `el("select"…)`, botones de icono, `th`, `svg` sin nombre accesible, y
verificación de contraste de la paleta en `styles-constants.mjs`.

## Hallazgos corregidos

| # | Archivo:línea (main) | Hallazgo | Criterio | Fix |
|---|----------------------|----------|----------|-----|
| 1 | `client-catalog.mjs:11-18` | Los 8 `th` del thead del catálogo no declaran `scope`; la fila de cabeceras es anónima para lectores de pantalla | 1.3.1 | `scope="col"` en cada `th` |
| 2 | `client-catalog.mjs:136` | La cabecera de la tabla de diagnósticos tampoco declara `scope` | 1.3.1 | `scope="col"` en el `th` generado |
| 3 | `client-catalog.mjs:183` | Input del ID de proveedor autodescrito solo por `placeholder` (no es nombre accesible) | 1.3.1 / 4.1.2 | `aria-label` «ID del proveedor» |
| 4 | `client-catalog.mjs:189` | Input del nombre legible de proveedor, mismo problema | 1.3.1 / 4.1.2 | `aria-label` «Nombre legible del proveedor» |
| 5 | `client-catalog.mjs:260` | Botón ✎ (renombrar) de icono sin nombre accesible estable | 4.1.2 | `aria-label` bilingüe |
| 6 | `client-catalog.mjs:277-278` | Botón ✕ (quitar proveedor) sin `title` ni nombre accesible | 4.1.2 / 2.4.6 | `title` + `aria-label` que incluye el id del proveedor |
| 7 | `core-cost.mjs:100` | El `select` del modelo de coste queda fuera del `span` «Modelo:»; sin label asociado | 1.3.1 / 4.1.2 | `aria-label` «Modelo para la estimación de coste» |
| 8 | `client-bench.mjs:222` | El scatter SVG tenía `role="img"` pero ningún nombre accesible (gráfico mudo) | 1.1.1 | `aria-label` que describe ejes y contenido |

## Hallazgos diferidos (con justificación)

| Archivo:línea (main) | Hallazgo | Motivo del diferimiento |
|----------------------|----------|-------------------------|
| `client-routers.mjs:52,70,85,89,93,106,110,113`; `client-routers-core.mjs:105,132` | Inputs/selects del panel de routers sin nombre accesible | Territorio de la issue #915 (panel en construcción en paralelo); se evita tocar `client-routers*` para no generar conflictos de merge. **Follow-up: «Historial/routers panel a11y» tras #915.** ✅ Resuelto en wave 2 (issue #938), ver sección inferior. |
| `client-bench.mjs` (tabla bench, `th` con `role="button"` + `aria-sort` + `tabindex`) | Cabeceras ordenables sin `scope` | Patrón aceptado: el `role="button"` redefine la semántica de cabecera (la celda actúa como control ordenable y se autodescribe con `aria-sort`). Sin acción. |

## Verificado como conforme (sin cambios)

- Tabs: `role="tablist"` / `role="tab"` / `role="tabpanel"` + `aria-selected` + `tabindex` (`body-strings.mjs:34,242`).
- Labels `<label for>` en búsqueda del catálogo (`body-strings.mjs:119`), paneles Router/Prompt (`body-strings.mjs:258,261`) y `maxConcurrency` (`client-routing.mjs:399`).
- Diálogos: `role="dialog"` + `aria-modal` + `aria-label` (`client-routing.mjs:105`), botón ✕ de cierre con `aria-label` (`client-routing.mjs:109`), búsqueda del model picker (`client-routing.mjs:115`).
- Selects de routing autodescritos vía `selectFrom(…, label)` (#897, `client-routing.mjs:54-57`).
- Chips de fallback ↑/↓/✕ con `title` + `aria-label` por fila (`client-routing.mjs:253-255`).
- Regiones `aria-live="polite"` para anuncios de guardado (#749, `client-modal.mjs:146`, `client-routers-core.mjs:42`, `core-filter-ui.mjs:221`) y focus trap en modales.
- Foco visible global `:focus-visible` (`styles-modals.mjs:253`) y en cabeceras ordenables (`styles-constants.mjs:179`).
- Contraste de la paleta sobre fondo blanco (WCAG 1.4.3 AA, texto normal ≥ 4.5:1): muted `#59636e` ≈ 6.1:1, verde `#1a7f37` ≈ 5.1:1, rojo `#cf222e` ≈ 5.35:1, ámbar `#9a6700` ≈ 4.87:1. Todas pasan.
- Sin `innerHTML` en el renderer; todo el DOM se construye con `el()`/`svgEl()` de `core-dom.mjs`.
- Panel de salud de routers (#912) con `dt`/`dd` semánticos vía `defs()`.

## Tests

`model-router/test/renderer-a11y.test.mjs` (nuevo, 3 tests, sandbox `vm` con el DOM de
juguete del repo):

1. Cada `th` del catálogo y de diagnósticos declara `scope="col"`.
2. Los inputs del editor de etiquetas de proveedor y los botones ✕/✎ llevan nombre
   accesible (el ✕ incluye el id del proveedor).
3. El scatter SVG tiene `role="img"` + `aria-label`.

Goldens regenerados con `node scripts/update-goldens.mjs --yes` (client-catalog.js,
client-bench.js, client-core.js, renderer.html).

---

# Wave 2 — round 37 (issue #938): foco, ARIA y contraste en paneles Routers, Historial y Salud

Alcance: `model-router/renderer/` sobre `origin/main` (0cf978e). Cierra los hallazgos
diferidos en la auditoría round 36 (#917) que quedaron como follow-up tras #915, y añade
las superficies nuevas: panel Routers (`client-routers.mjs`, `client-routers-core.mjs`),
Historial (`client-history.mjs`) y Salud (`client-health.mjs`).

## Hallazgos corregidos en wave 2

| # | Archivo:línea (main) | Hallazgo | Criterio | Fix |
|---|----------------------|----------|----------|-----|
| 1 | `client-history.mjs` (`renderRouterHistory`) | La lista de entradas del historial no declara semántica de lista; un lector de pantalla no anuncia cuántas entradas hay | 1.3.1 | `role="list"` + `aria-label` «Entradas del historial de routers» en el contenedor |
| 2 | `client-health.mjs` (`renderRouterHealth`) | El panel de salud se repinta sin anuncio: los cambios de estado no se comunican a lectores de pantalla | 4.1.3 | `aria-live="polite"` en el contenedor del panel |
| 3 | `client-routers-core.mjs` (`renderRouters`) | Las tarjetas de routers guardados son `div` anónimos; el panel vacío no se excluye del árbol de accesibilidad | 1.3.1 / 4.1.2 | `role="list"` + `aria-label` «Routers guardados»; cada tarjeta `role="listitem"`; `role="presentation"` en el estado vacío |
| 4 | `client-routers.mjs` (`renderRouterEditor`) | Las filas de ruta no agrupan sus controles; los inputs/selects de ruta carecían de contexto accesible | 1.3.1 | Cada fila `role="group"` con `aria-label` «Ruta N» |
| 5 | `client-routers.mjs` (`renderRouterEditor`) | Pulsar «Quitar ruta» destruye el botón enfocado: el foco caería al `<body>` y el usuario de teclado perdería su sitio | 2.4.3 | El botón «+ Añadir ruta» recibe `id="routerAddRoute"` y el handler de «Quitar ruta» devuelve el foco ahí tras el repintado |

## Bug estrechamente acoplado corregido

Los handlers de «+ Añadir ruta» y «Quitar ruta» repintaban con `renderRouterEditor(router
|| draft)`: al pasar el parámetro `router` (un snapshot previo del draft) el repintado
re-clonaba desde ese snapshot y descartaba la mutación acabada de hacer — los cambios de
rutas (y cualquier edición tecleada) se perdían en cada añadir/quitar, tanto en modo
«router nuevo» como editando uno existente. Ahora los handlers repintan con
`renderRouterEditor(null)`, que conserva el draft mutado. Sin este arreglo el foco
devuelto en el hallazgo 5 señalaría una fila que sigue en pantalla.

## Verificado como conforme (sin cambios)

- Contraste AA de la paleta sobre fondo del panel (1.4.3): texto `#1f2328`, muted
  `#59636e` ≈ 6.1:1, verde `#1a7f37` ≈ 5.1:1, rojo `#cf222e` ≈ 5.35:1, ámbar
  `#9a6700` ≈ 4.87:1. Verificado por test contra `styles.mjs` (todos ≥ 4.5:1).
- Sin `innerHTML` en el renderer; todo el DOM se construye con `el()`.
- `no-store` y `ClientError` intactos: los cambios son solo de atributos ARIA/foco en el
  renderer.

## Tests

`model-router/test/renderer-a11y.test.mjs` ampliado (+7 tests, 10 en total):

1. Historial: `role="list"` + `aria-label` + resumen de estado.
2. Modal de restaurar: botones `type="button"` y foco en «Restaurar».
3. Salud: `aria-live="polite"` y los 4 pares `dt`/`dd`.
4. Routers: `role="list"`/`listitem` y `role="presentation"` en vacío.
5. Editor: filas `role="group"` y todo input/select de ruta con label accesible.
6. Editor: «Quitar ruta» devuelve el foco a «+ Añadir ruta» y elimina la fila.
7. Paleta: contraste AA (WCAG 2.1) de los tokens usados en los paneles.

Goldens regenerados con `node scripts/update-goldens.mjs --yes`.
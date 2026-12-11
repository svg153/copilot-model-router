# Renderer / Renderizador

> Bilingual reference (ES/EN) — renderer module map and client-side chunks.
> Referencia bilingüe (ES/EN) — mapa de módulos del renderizador y chunks del lado cliente.

Part of [`docs/architecture.md`](../architecture.md).

---

## `model-router/renderer/` — module map / mapa de módulos (issues #470, #486)

```
renderer/
├── index.mjs               — entrada del renderer
├── styles.mjs              — ensamblador: STYLES = STYLES_THEME + STYLES_BASE + STYLES_MODALS
├── styles-theme.mjs        — STYLES_THEME: tokens --vscode-* → variables del panel
│                              (tema claro/oscuro/alto contraste en runtime, issue #641)
├── styles-constants.mjs    — STYLES_BASE: root, layout, cabecera, tablas, chips
├── styles-modals.mjs       — STYLES_MODALS: modales picker, cards, metros, escena,
│                              scrollbars (issue #470; renombrado en #486 desde el
│                              antiguo nombre «…-2» sin semántica)
├── client-scene.mjs        — ensamblador de CLIENT_SCENE desde los chunks
├── client-scene-render.mjs — helpers scenePoints() + buildScene() (issue #466)
├── client-routers.mjs      — ensamblador de CLIENT_ROUTERS
├── client-routers-core.mjs — pill de estado, bookkeeping undo, render de lista
│                              (issue #470)
├── body-strings.mjs        — HTML i18n de cada sección del body, una función por
│                              sección (issue #460)
└── body.mjs · catalog-filter.mjs · client-{actions,bench,catalog,core,guide,
    modal,routing,sse}.mjs · core-{dom,filter-ui,filtering,format,scoring,
    state}.mjs — resto de chunks del canvas
```

EN: the renderer is the canvas panel. It reads state through GETs and applies
changes through POSTs echoing `X-Router-Token` (and `Authorization: Bearer` on
the SSE stream, #467). The assembler modules in `renderer/` concatenate chunks
back with `join("\n")` to produce byte-identical goldens guarded by
`scripts/update-goldens.mjs --check` in CI.

ES: el renderizador es el panel del canvas. Lee el estado con los GET y aplica
cambios con POST haciendo eco de `X-Router-Token` (y `Authorization: Bearer` en
el stream SSE, #467). Los módulos ensambladores de `renderer/` concatenan los
chunks de vuelta con `join("\n")` para producir goldens byte-idénticos custodiados
por `scripts/update-goldens.mjs --check` en CI.

---

## Lazy panel chunks / Chunks de panel lazy (issues #920 → #981)

EN: heavy panels are not embedded in the inline entry. They ship as same-origin
on-demand chunks served at `/panels/<name>.js` (allow-listed in
`server/routes/meta.mjs`, assembled server-side by `server/panels-lazy.mjs`) and
are fetched by `ensurePanelChunk` in `renderer/core-panels.mjs` when the tab
activates: health/history/routers (Routers tab), guide (Guide tab),
scene/bench-panel (Bench tab). Round 3 (#981) moved the routers bucket
(`client-routers.mjs` + `client-routers-core.mjs`, 69.953 bytes) out of the
eager bundle, shrinking it from 229,879 to 162,203 bytes. The budget in
`scripts/renderer-bundle.baseline.json` pins the measured eager size with a
5% margin (`marginPercent`), so any regressing reintroduction fails both
`node scripts/analyze-renderer-bundle.mjs --gate` and the
`renderer-bundle-split.test.mjs` budget test.

ES: los paneles pesados no se embeben en la entrada inline. Se sirven como
chunks on-demand same-origin en `/panels/<name>.js` (allow-list en
`server/routes/meta.mjs`, ensamblados server-side por `server/panels-lazy.mjs`)
y los carga `ensurePanelChunk` en `renderer/core-panels.mjs` al activarse la
tab: health/history/routers (tab Routers), guide (tab Guide),
scene/bench-panel (tab Bench). El round 3 (#981) sacó el bloque de routers
(`client-routers.mjs` + `client-routers-core.mjs`, 69.953 bytes) del bundle
eager, que pasó de 229.879 a 162.203 bytes. El presupuesto en
`scripts/renderer-bundle.baseline.json` fija la medida eager con un margen del
5% (`marginPercent`), de modo que cualquier reintegración regresiva falla tanto
`node scripts/analyze-renderer-bundle.mjs --gate` como el test de presupuesto
de `renderer-bundle-split.test.mjs`.

---

## `renderer/body-strings.mjs` — contrato / contract (issue #460)

EN: extracted verbatim from `body.mjs` in #460 (shipped in PR #508). It owns the
i18n HTML of each section of the canvas body and exports exactly one function
per section — `headerHtml()`, `barTopHtml()`, `tabsHtml()`, `routingHtml()`,
`routersHtml()`, `catalogHtml()`, `benchHtml()`, `sceneHtml()`, `guideHtml()` —
each returning a static HTML template string. Contract details:

- **Bilingual by construction**: every visible string ships as a pair of
  `<span class="ie">` (Spanish) and `<span class="ien">` (English); the language
  toggle switches between them client-side. No runtime i18n lookup happens here.
- **No state, no I/O**: the functions are pure — they parse nothing and fetch
  nothing; they only normalize the markup shape (section → one function, tab
  order preserved).
- **Sole consumer**: `renderer/body.mjs` imports the nine functions and joins
  them in tab order into the exported `BODY` constant, which `renderer/index.mjs`
  embeds into the canvas HTML (guarded by the goldens in CI).
- **Tests**: `model-router/test/body-strings.test.mjs` asserts one exported
  function per section, that `BODY` joins them in tab order, and that every tab
  has its button and panel inside its own section.

ES: extraído verbatim de `body.mjs` en #460 (empezado en PR #508). Posee el HTML
i18n de cada sección del body del canvas y exporta exactamente una función por
sección — `headerHtml()`, `barTopHtml()`, `tabsHtml()`, `routingHtml()`,
`routersHtml()`, `catalogHtml()`, `benchHtml()`, `sceneHtml()`, `guideHtml()` —
cada una devuelve un template HTML estático. Detalles del contrato:

- **Bilingüe por construcción**: cada string visible viaja como par de
  `<span class="ie">` (español) y `<span class="ien">` (inglés); el toggle de
  idioma los intercambia en el cliente. Aquí no hay ninguna búsqueda i18n en
  tiempo de ejecución.
- **Sin estado, sin I/O**: las funciones son puras — no parsean ni hacen fetch;
  solo normalizan la forma del marcado (una sección → una función, orden de
  pestañas preservado).
- **Único consumidor**: `renderer/body.mjs` importa las nueve funciones y las
  une en orden de pestañas en la constante exportada `BODY`, que `renderer/index.mjs`
  incrusta en el HTML del canvas (custodiado por los goldens en CI).
- **Tests**: `model-router/test/body-strings.test.mjs` comprueba una función por
  sección, que `BODY` las une en orden de pestañas y que cada pestaña tiene su
  botón y su panel dentro de su sección.

---

## E2E flows 16-18 — dominio `coverage` / dominio de cobertura (issue #559, PR #563)

EN: `scripts/e2e/coverage.mjs` covers critical server routes that had no
real-HTTP assertions. Each flow restores what it changes so later domains stay
unperturbed:

- **Flow 16 — read paths + guards**: `GET /defaults` and `GET /data` (200,
  `cache-control: no-store`, valid shape, no path leaks), 404 on unknown paths
  and non-bundled vendor assets, vendor path-traversal (`..%2f`) → 404, and the
  Host-binder guard (raw `http.request` with a foreign `Host` header → 403,
  because `fetch` forbids setting `Host`).
- **Flow 17 — `/routers/delete` + `/routers/undo` cycle**: saves a second
  router, confirms it lists; delete with a stale `baseRevision` → 412 with the
  server conflict payload; delete with the correct revision → 200 (router gone,
  `undos` depth increases); `/routers/undo` restores it.
- **Flow 18 — `POST /reset` → undo restores**: captures the current routing and
  revision, resets to defaults (200, revision advanced), then `POST /undo`
  restores the pre-reset state both in the response and on disk.

Dependency sketch among the e2e modules (`scripts/e2e.mjs` is the orchestrator;
each module exports `run(ctx)` and shares `helpers.mjs` fixtures + HTTP harness
— `get`, `post`, `check`, `report`, `assertNoPathLeak`):

```
basics(1) → routers(2-4) → conflicts(5) → sse(6) → canvas(7) → persistence(8)
    → conflicts(9) → catalog(10) → subagent(11) → gaps(12-15) → coverage(16-18)
```

Ordering constraints that matter for `coverage.mjs`: it runs **after** `gaps.mjs`
(issue #559), because flow 18's `/reset` pushes an undo snapshot that could
perturb the gaps domain's undo-stack assertions if it ran earlier.

ES: `scripts/e2e/coverage.mjs` cubre rutas críticas del servidor que no tenían
aserciones a nivel HTTP real. Cada flujo restaura lo que cambia para no perturbar
los dominios posteriores:

- **Flow 16 — paths de lectura + guardas**: `GET /defaults` y `GET /data` (200,
  `cache-control: no-store`, forma válida, sin fugas de paths), 404 en paths
  desconocidos y assets vendor no empaquetados, path-traversal de vendor
  (`..%2f`) → 404, y la guarda del Host-binder (`http.request` crudo con un
  header `Host` ajeno → 403, porque `fetch` prohíbe fijar `Host`).
- **Flow 17 — ciclo `/routers/delete` + `/routers/undo`**: guarda un segundo
  router y confirma que aparece en la lista; borrado con `baseRevision` obsoleta
  → 412 con el payload de conflicto del servidor; borrado con la revisión
  correcta → 200 (router fuera, profundidad de `undos` aumenta);
  `/routers/undo` lo restaura.
- **Flow 18 — `POST /reset` → undo restaura**: captura el routing y la revisión
  actuales, restaura los valores por defecto (200, revisión avanza), y
  `POST /undo` restaura el estado previo tanto en la respuesta como en disco.

Sketch de dependencias entre los módulos e2e (`scripts/e2e.mjs` es el
orquestador; cada módulo exporta `run(ctx)` y comparte los fixtures + harness
HTTP de `helpers.mjs` — `get`, `post`, `check`, `report`, `assertNoPathLeak`):

```
basics(1) → routers(2-4) → conflicts(5) → sse(6) → canvas(7) → persistence(8)
    → conflicts(9) → catalog(10) → subagent(11) → gaps(12-15) → coverage(16-18)
```

Restricciones de orden que importan para `coverage.mjs`: corre **después** de
`gaps.mjs` (issue #559), porque el `/reset` del flow 18 empuja un snapshot de
undo que podría perturbar las aserciones del stack de undo del dominio gaps si
corriera antes. La suite completa y sus gates viven en
[`docs/e2e.md`](../e2e.md).

---

## Post-split rules / Reglas post-split

Since the #486 rename the old non-semantic `…-2` file name no longer appears
anywhere in the repository — `git grep` for it returns zero hits.

Dos reglas mantienen honestas las divisiones: los goldens son byte-idénticos
(los módulos ensambladores de `renderer/` concatenan los chunks de vuelta con
`join("\n")`, y `scripts/update-goldens.mjs --check` los custodia en CI), y
desde el rename de #486 el antiguo nombre «…-2» sin semántica ya no aparece en
ninguna parte del repositorio: `git grep` sobre él da cero resultados.
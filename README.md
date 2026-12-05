# copilot-model-router

Extensión de canvas para la app de escritorio **GitHub Copilot**: decide qué modelo
de IA se usa para cada tipo de tarea, para que el trabajo masivo no acabe en modelos
premium por culpa de `Auto`.

Read this in other languages: [ES](README.md) | [EN](README.en.md)

## Qué incluye

| Pieza | Qué hace |
| --- | --- |
| **Model Router** canvas | Configure the model and reasoning effort for Orchestrate, Plan, Execute, and Verify, and pin a model and enforcement policy for each subagent. |
| Catálogo de modelos | Se lee en vivo de la sesión, así que refleja tu plan y tus proveedores reales. |
| Pestaña **Comparativa** | Ranking de benchmarks públicos, gráfico calidad/precio, una recomendación por tipo de subagente y **filtros por fabricante y por modelo**. |
| Pestaña **3D** | Mapa tridimensional de los 70 modelos medidos (calidad, precio y velocidad) con marco de referencia, rejilla y etiquetas de eje. Arranca solo con los modelos que puedes elegir y tiene filtros propios por estimadas, sin precio y fabricante. Solo se carga al abrir la pestaña. |
| Workflow `plan-then-execute` | Orchestrate decomposes the task and supplies targets; Plan creates a detailed plan; Execute works in parallel; Verify independently checks the results. |
| Ajustes de subagentes | Se aplican a la sesión viva vía `session.rpc.tools.updateSubagentSettings`. |
| Bloque de política | Al iniciar sesión se inyecta `<model-routing-policy>` para que el agente enrute a propósito. |
| Instantánea de datos | `model-router/data/models-enriched.json`: fabricante, precio, notas de benchmark y velocidad de 279 modelos, regenerada cada semana por un GitHub Action. |

## Default workflow routing

The four workflow roles use these model IDs by default. They remain configured even if
the current live catalog does not list them; the workflow does not silently substitute a
different model. A user can still override each model from the canvas or workflow args.

| Stage | Model | Reasoning effort |
| --- | --- | --- |
| Orchestrate | `deepseek-v4-flash` | `high` |
| Plan | `glm5.3-flash` | `max` |
| Execute | `qwen3.8-flash` | `low` |
| Verify | `mimo-v2.6-flash` | `medium` |

Orchestrate produces a task decomposition and targets for Plan only. It must not implement
changes. Plan receives the orchestration summary and targets, then produces a detailed,
implementation-ready plan. When explicit targets are provided, they remain the Execute
units and are also included in the planning targets.
Orchestrated targets are required to be self-contained and pairwise non-overlapping;
dependent or conflicting changes must be grouped into one target before Execute runs
its units in parallel.

The six built-in subagents (`explore`, `task`, `general-purpose`, `code-review`,
`research`, `security-review`) retain their independently configured routing. Missing
Orchestrate settings in older `routing.json` files are filled from the defaults without
replacing existing Plan, Execute, Verify, or subagent settings.

Resetting routing writes the built-in defaults and replaces customized role settings.

### Columna *Enforcement*

Cada fila de subagente tiene un desplegable **Enforcement** con tres opciones:

| Valor | Efecto |
| --- | --- |
| `required` | La fijación es **obligatoria**: si el agente pide otro modelo en la llamada al tool `task`, se rechaza y se usa el fijado. |
| `preferred` | La fijación es la **opción por defecto**, pero un `model` explícito en la llamada gana. |
| *inherit* (vacío) | No se escribe `modelPolicy`; aplica el comportamiento por defecto del runtime. |

`inherit` borra la clave del fichero de configuración en lugar de escribir un valor, así
que la entrada del subagente vuelve a comportarse como si esta extensión no la tocara.

## Routers (estilo VS Code)

Un **router** es una definición reutilizable de rutas de modelo: cada ruta tiene un
nombre, una lista de modelos, un `effort` opcional y un criterio `when` que describe
qué tipo de tarea debe tomarse por esa ruta. Los routers se persisten en
`$COPILOT_HOME/extensions/model-router/routers/*.json` (fuera de `routing.json`, uno
por fichero) y se administran desde la pestaña **Routers** del canvas.

- **Guardar / eliminar / deshacer**: cada cambio en `routers/` deja un snapshot en
  `routers.bak/undo-<n>/`, así que el botón **Deshacer** repite paso a paso el último
  cambio encadenado: se pueden deshacer varios (la pila guarda como máximo 10). La única
  excepción es el primer router creado sobre una carpeta vacía y sin historial previo:
  no hay estado anterior que capturar, así que no se apila nivel y esa creación no es
  deshacible. Cada
  snapshot es una foto completa de `routers/`, de modo que los routers creados después
  del snapshot sí desaparecen al deshacer. La pestaña informa en todo momento de
  cuántos deshaceres quedan. Con la pila agotada, `POST /routers/undo` responde `400`
  con «No hay una versión anterior de los routers que deshacer» en lugar de un éxito
  vacío; si lo que sobran son snapshots que ya coinciden con el estado actual, el aviso
  es «No hay cambios que deshacer».
  La búsqueda del snapshot anterior usa un *backoff*
  con tope de 50 iteraciones y 5 ms entre intentos, lo que acota la latencia máxima en
  ≈6.1 segundos en el peor caso (issue #237; cota exacta 6125 ms, issue #246). La
  profundidad del *undo stack* se cachea
  para evitar reescaneos del directorio en cada lectura (issue #196).
  Hay control de concurrencia: si los routers
  cambiaron desde la revisión que conocías, el guardado se rechaza con un 412 en vez
  de pisar el cambio ajeno. Ojo con el alcance: la serialización de escrituras es
  **por proceso** (un mutex de promesas, #167), así que el 412 es exacto entre
  escrituras concurrentes del mismo proceso, pero **de mejor esfuerzo entre procesos
  distintos** — cada ventana del canvas arranca su propio servidor loopback sobre el
  mismo `routers/`, y dos ventanas pueden solapar su comprobación y su escritura sin
  que salte el conflicto (límite documentado en #182; ver
  *Seguridad del servidor loopback*). El `baseRevision` que se envía es siempre la revisión de
  `routers/`: aplicar un router, que solo toca `routing.json`, no la altera.
- **Rename transaccional y reconciliación en el arranque (issues #167/#178)**: renombrar un
  router es un swap con journal. La intención (`from`, `to`, contenido nuevo y previo) se
  escribe primero en un sidecar oculto `.rename-*` de `routers/`, y un único `rename` atómico
  hace aparecer el nombre nuevo en el instante exacto en que desaparece el viejo: los dos
  nombres no coexisten nunca. Cada mutación agota antes los journals pendientes bajo el mutex
  de serialización, **y el arranque del servidor también**: `startServer` espera a
  `reconcileRouters()` antes de que el servidor pueda servir una lectura de `routers/`. Así, un
  proceso muerto a mitad de rename ya no deja el directorio incoherente (contenido nuevo bajo el
  nombre viejo + journal huérfano) hasta que el usuario vuelve a guardar: se converge solo al
  relanzarse la extensión. Un fallo de esa reconciliación no impide arrancar —queda en el log
  local y la siguiente mutación la reintenta—, y un journal ilegible o con nombres inseguros se
  retira sin tocar ningún router.
  EN: Transactional rename and startup reconciliation (issues #167/#178). Renaming a router is a
  journalled swap. The intent (`from`, `to`, new and previous content) lands first in a hidden
  `.rename-*` sidecar inside `routers/`, then a single atomic `rename` makes the new name appear
  at the exact instant the old one disappears, so the two names never coexist. Every mutation
  settles pending journals first under the serialisation mutex, **and so does the server
  startup**: `startServer` awaits `reconcileRouters()` before the server can serve any routers
  read. A process that died mid-rename therefore no longer leaves the directory inconsistent
  (new content under the old name plus an orphan journal) until the user saves again — it
  converges on its own when the extension restarts. A failing reconcile never blocks startup
  (it goes to the local log and the next mutation retries it), and an unreadable journal or one
  carrying unsafe names is dropped without touching any router.
- **Aplicar router**: el botón *Aplicar router* traduce las rutas del router a
  pines por rol de `routing.json` (orquestar/planificar/ejecutar/verificar) usando
  los criterios `when` y el catálogo de modelos. Los ids de modelo que no existen en
  el catálogo **se reportan, nunca se sustituyen**: la operación falla de forma
  visible en lugar de fijar un modelo inventado. Además guarda un snapshot
  `activeRouter` en `routing.json` para que el workflow sepa qué router estaba activo.
  Si después de aplicar, guardar o borrar el panel no consigue refrescar la lista,
  lo dice en el estado de la pestaña (en amarillo) y sigue con la última revisión
  conocida en vez de avanzar en silencio con datos dudosos. En el caso de guardar,
  además la lista se sincroniza con el router canónico que devuelve la propia
  respuesta de guardado, así que el router recién guardado se ve aunque el refresco
  falle (issue #121).
- **Switching `auto` + decisor explícito**: si el router usa `switching: "auto"`, el
  workflow *plan-then-execute* consulta en cada etapa a un modelo barato (el rol
  `execute`) con un prompt de decisión estricta en JSON; la ruta elegida fija el
  modelo y el `effort` de esa etapa. Si el decisor no responde algo parseable, se
  cae al modelo del rol sin interrumpir el workflow. También existe el workflow
  **`router-decide`** (registrado como herramienta) para pedir una decisión puntual
  a un router activo o por nombre, sin ejecutar nada.
- **Límite conocido**: el decisor solo se consulta en las etapas del workflow interno
  (`planThenExecute`); la decisión no reescrite los pines de subagentes externos.

## Cómo llega el modelo a un subagente

Orden de resolución, de mayor a menor prioridad:

1. `model` explícito en la llamada al tool `task`
2. Override de sesión viva (`updateSubagentSettings`) ← lo que aplica esta extensión
3. `settings.json` → `subagents.agents.<nombre>` (lo que escribe `/subagents`)
4. Frontmatter del agente
5. Hereda del padre

`modelPolicy` decide qué ocurre cuando el paso 1 choca con el 2 o el 3:

- `"preferred"` (valor por defecto del runtime) → gana el override del paso 1; la
  fijación es solo una sugerencia y el agente puede escalar a un modelo premium.
- `"required"` → el override del paso 1 se rechaza; siempre se usa el modelo fijado.

## Session catalog and model diagnostics

The **Catalog** canvas tab shows the exact model IDs and provider labels returned by
the current session's `session.rpc.model.list()`, the catalog source, and its last
refresh timestamp. A diagnostics table compares each configured workflow role *and* each
pinned subagent (with its `modelPolicy`) against that list. **Listed by live runtime** means the exact ID was returned by the session;
it does not test credentials, endpoint connectivity, or inference. **Not exposed by this
session** means only that this session's list omitted it; it does not prove that the
provider or model is absent from the desktop app's settings.

The refresh button bypasses the extension's catalog cache. If the RPC fails, the
fallback catalog is explicitly marked as display-only and all role availability is
reported as unknown rather than available.

The Copilot SDK documentation describes `onListModels` as a callback on a
`CopilotClient` instance. It replaces that client's `models.list` RPC, but this extension
joins an already-running session; it cannot register a callback on the app-owned client.
The current extension API also does not expose a supported provider-registry or
credential-store reader. Therefore provider settings cannot be used here as evidence
that this session can invoke a model.

The policy injected into the session uses the saved model IDs and settings; the live
catalog is diagnostic only and never silently substitutes a different model.

Model IDs are normalized against the catalog whenever routing is saved, loaded, or
reset: a bare ID that exactly one catalog model carries (for example `qwen3.8-flash`)
is persisted as that model's canonical provider-qualified ID, because the runtime cannot
resolve a bare BYOK ID and silently routes the call somewhere else even under
`modelPolicy: "required"`. An ID that already carries a provider prefix is never
remapped onto another provider, and an ambiguous or unknown ID is left verbatim rather
than guessed. Loading heals in memory only, so a previously saved file is not rewritten
until the next save; with no catalog available, nothing changes.

To add providers, open **Settings → Model providers → Add provider** in the GitHub
Copilot desktop app, save its endpoint and model, then select that model in the app's
model picker. For the standalone CLI, add provider and model entries to
`~/.copilot/providers.json` (or configure `COPILOT_PROVIDERS_CONFIG`) and restart the
CLI. The CLI configuration can contain plaintext credentials; keep it private and do
not commit or copy credentials into this extension. See the [Copilot app
guide](https://docs.github.com/en/copilot/how-tos/github-copilot-app/add-llm-models)
and [Copilot CLI guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models).

### Fabricante, precio y notas de benchmark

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

### De dónde salen los benchmarks

`scripts/build-data.mjs` cruza tres fuentes públicas y sin clave, y escribe la instantánea:

```mermaid
flowchart LR
    A[GitHub Action semanal<br/>refresh-data.yml] -->|fetch| B[fuentes públicas:<br/>models.dev · chinese-llm-benchmark · showdown]
    B -->|scripts/build-data.mjs| C[models-enriched.json<br/>~213 KB, vía en la extensión]
    C -->|cruce por id normalizado| D[enrichment en runtime<br/>enrichment.mjs]
    D --> E[Catalog tab:<br/>columna «Origen del dato»]
    D --> F[Comparativa / 3D:<br/>notas y estimaciones de benchmark]
    G[Heurística vendor-hints.mjs] -.último recurso.-> D
```

| Fuente | Aporta |
| --- | --- |
| [`anomalyco/models.dev`](https://github.com/anomalyco/models.dev) | Fabricante, familia, contexto, capacidades y precio de API. Se filtra a los proveedores creadores; el recuento exacto de ids únicos queda marcado en `meta.counts`. |
| [`jeinlee1991/chinese-llm-benchmark`](https://github.com/jeinlee1991/chinese-llm-benchmark) | Notas reales de razonamiento, código, agentes, `TAU` y `Terminal-Bench`. Es la fuente de calidad. |
| [`verseles/showdown`](https://github.com/verseles/showdown) | Velocidad de salida y latencia del primer token. Se usa como contraste y para completar familias. |

<!-- model-counts:start -->
Generated by `scripts/check-readme.mjs --write` from `meta.counts`.

Resultado: **279 modelos, 279 con fabricante, 240 con precio, 70 con benchmarks y 57 con velocidad**.
<!-- model-counts:end -->

La instantánea pesa ~190 KB y va dentro de la extensión, así que el panel
funciona sin red; si el fichero tiene más de una semana, se intenta descargar el más
reciente y se cachea en `artifacts/`.

> No hay ninguna API pública y sin clave que devuelva notas de calidad: LMArena responde
> 403, Artificial Analysis 401 y el dataset de HuggingFace está restringido. Por eso el
> ranking se construye con un repositorio mantenido en GitHub en lugar de consultarse en vivo.

> **In English:** model metadata is never invented at runtime. A weekly GitHub Action
> refreshes `models-enriched.json` from three public sources (models.dev for vendor/price,
> chinese-llm-benchmark for quality notes, showdown for speed); the runtime enriches each
> catalog model by normalized-id lookup, falls back to same-family estimates, and only as a
> last resort infers the vendor from the id itself (`vendor-hints.mjs`, anchored segment
> prefix matching). The Catalog tab shows exactly which origin supplied each value in the
> **Data origin** column, and estimated benchmark notes are always flagged as such.

### Fuentes de datos y créditos

Ninguno de estos datos es propio: todo el mérito es de los proyectos que los publican. Se
enumeran aquí para que quede claro de dónde sale cada cifra y bajo qué condiciones se usa.

| Origen | Qué se usa | Licencia | Enlace |
| --- | --- | --- | --- |
| **anomalyco/models.dev** (antes `sst/models.dev`) | Fabricante, precios, contexto, capacidades y pesos abiertos | **MIT** | <https://github.com/anomalyco/models.dev> |
| **jeinlee1991/chinese-llm-benchmark** | Todas las notas de benchmark | **Sin licencia declarada** | <https://github.com/jeinlee1991/chinese-llm-benchmark> |
| **verseles/showdown** | Velocidad de salida y latencia del primer token | **AGPL-3.0** | <https://github.com/verseles/showdown> |
| **three.js** | Dibujo de la pestaña 3D (empaquetado, funciona sin conexión) | **MIT** | <https://github.com/mrdoob/three.js> |

Dos matices de licencia que conviene tener presentes:

- **`verseles/showdown` es AGPL-3.0.** De ahí solo se extraen **valores numéricos** de
  velocidad y latencia —no se copia código ni se enlaza su biblioteca—, pero la licencia
  está declarada y el origen acreditado. Si prefieres no depender de una fuente AGPL,
  quitarla solo cuesta el eje de velocidad del 3D y la columna *Velocidad* de la tabla.
- **`jeinlee1991/chinese-llm-benchmark` no declara licencia.** Es un repositorio público
  de investigación con las puntuaciones ya publicadas; solo se reproducen esos números,
  sin copiar su código ni su texto. Si el proyecto publica una licencia más adelante,
  conviene revisarla.

El script que hace el cruce (`scripts/build-data.mjs`) deja constancia de las tres URLs en
`meta.sources` de la instantánea, y la pestaña **Guía** del panel las muestra con enlace
directo.

Las dos fuentes de GitHub van **fijadas a un SHA de commit** en `SOURCE_URLS`, de modo que
una reconstrucción descarga bytes idénticos y reproduce los hashes de `manifest.json`;
`models.dev` es una API versionada y no admite fijación. Para actualizar una fijación:
mirar el HEAD del repositorio fuente (`gh api repos/<owner>/<repo>/commits/main --jq .sha`),
sustituir el SHA en `SOURCE_URLS`, regenerar (`node scripts/build-data.mjs`) y commitear la
instantánea junto con la nueva fijación.

#### Base legal de la reutilización

Esta instantánea es una **recopilación derivada con estructura propia**, no una copia de
ningún proyecto. En concreto:

- **Solo se extraen hechos numéricos** (precios, tamaños de contexto, puntuaciones,
  velocidades). Los datos y las cifras no son objeto de derechos de autor.
- **No se copia código, ni texto, ni el diseño de las tablas, ni el criterio de selección
  y ordenación** de ninguna fuente. Esos elementos —los únicos que sí son protegibles— se
  quedan fuera.
- **No se redistribuye ningún fichero original.** Se descargan en tiempo de compilación y
  se descartan; lo que se publica son valores sueltos reorganizados.
- **Cada fuente conserva todos sus derechos**, con atribución visible en la tabla de
  arriba, en la pestaña Guía y dentro del propio JSON.

La procedencia **viaja con los datos**: `meta.licenses` guarda, por cada origen, el
repositorio, la licencia, el enlace y **qué se tomó exactamente**; `meta.notice` resume la
base anterior. Así, aunque alguien copie solo el fichero `.json`, la licencia y el origen
van con él.

**Retirada inmediata.** Si alguna fuente pide que se dejen de usar sus datos, basta con
borrar su entrada de `SOURCE_URLS` en `scripts/build-data.mjs`, volver a ejecutar el script
y los valores desaparecen de la instantánea; el panel sigue funcionando con el resto. Es un
cambio de una línea.

> Nada de esto es asesoramiento jurídico: es la justificación de por qué este proyecto usa
> datos públicos de la forma en que lo hace. Si el panel se fuese a explotar
> comercialmente, conviene una revisión profesional.

#### La tilde `~` en las notas

Cuando el benchmark no midió **ese** modelo exacto pero sí variantes de su misma familia,
el panel calcula la **mediana por métrica** de esas variantes y la marca con `~`:

- `deepseek-v4-flash` → estimado a partir de `deepseek-v4-flash-0424`.
- `qwen3.6` → mediana de las cuatro variantes `qwen3.6-*` medidas.

La búsqueda de familia es **solo hacia abajo** (`qwen3.6-*` sí, `qwen3.8-flash` no), para
no arrastrar una línea de producto entera, y siempre se presenta como estimación, nunca
como una medida directa. Sin esta regla, un modelo con fabricante y precio conocidos pero
sin nota exacta se quedaba sin ninguna referencia de calidad.

#### Modelos sin precio público

18 de los 70 modelos medidos no publican tarifa. No se pueden situar en un eje de precio,
así que en lugar de amontonarlos en el extremo caro —lo que los hacía parecer los más
caros— el 3D los dibuja **huecos, en un carril aparte** fuera del eje X, y la tabla los
deja con coste `—`.

### Cómo se calcula la recomendación

Cada rol (`explore`, `task`, `code-review`, `research`, `security-review`) tiene sus
propios benchmarks y sus propios pesos. La calidad se normaliza **por benchmark** contra
los 70 modelos del ranking público, así que 100 es el mejor medido y 0 el peor, y un
modelo solo se compara con otros que reportan la misma métrica. El coste entra como
categoría de precio del plan (o como precio de API en los modelos de clave propia) y la
velocidad como tokens por segundo.

Un modelo sin benchmarks **no** recibe una ventaja: se le asigna la media de los medidos,
y la tarjeta lo avisa. Sin eso, cualquier modelo barato sin datos ganaba todas las
recomendaciones por el simple hecho de no tener nada que lo penalizara.

### Actualización automática

`.github/workflows/refresh-data.yml` regenera la instantánea los lunes a las 05:17 UTC,
cuando cambia `scripts/build-data.mjs`, y a mano con *Run workflow*. **Nunca hace push
directo a `main`**: si el resultado difiere, la ejecución verifica la instantánea con
`--verify` y abre (o actualiza) la PR `chore/refresh-model-data` con el JSON regenerado y
su manifiesto, que se fusiona tras revisión. Si el resultado es idéntico no abre nada.
Como el script conserva el `generatedAt` cuando nada más cambia, dos ejecuciones seguidas
producen un fichero byte a byte igual.

```bash
node scripts/build-data.mjs   # regenerar en local
```

### Integridad de los datos de terceros

Cada ejecución de `scripts/build-data.mjs` escribe `model-router/data/manifest.json` con
el SHA-256 de la instantánea generada, de los ficheros `.js` vendorizados
(`model-router/vendor/`) y de cada descarga de models.dev, showdown y jeinlee1991.
Para comprobar localmente que lo commiteado coincide byte a byte con lo que se generó:

```bash
node scripts/build-data.mjs --verify   # 0 = todo OK, 1 = hay artefactos alterados, 2 = falta el manifiesto
```

Desde la issue #218 el loader también verifica la instantánea en runtime: `SNAPSHOT_URL`
apunta a la rama mutable `main`, así que `enrichment.mjs` descarga
`model-router/data/manifest.json` y solo acepta la copia remota si su SHA-256 coincide con
el declarado por el manifiesto (el mismo que regenera `refresh-data.yml` en la PR revisada).
Desde la issue #234 ambos ficheros se piden en paralelo (`Promise.allSettled`) con un timeout
de 8 s por petición y un deadline común de 10 s para el par, en lugar de los ~16 s secuenciales
que llegaban a costar. Ese deadline común usa un temporizador *ref'd* a propósito (issue #247,
documentado en la issue #260): si un fetch queda colgado, puede retrasar el cierre del proceso
hasta 10 s, porque mientras la pareja está en vuelo hay trabajo real que esperar; el temporizador
se limpia en cuanto ambas peticiones se resuelven, así que los llamantes normales no observan
ningún retraso. Ante un desajuste, un timeout o cualquier error de red, la remota se
descarta y se usa la copia cacheada local. No hay un SHA fijado estático en el código — eso volvería
obsoleta cada refresh—: la referencia es siempre el manifiesto que sirve el propio flujo de
refresh. `loadEnrichment` expone el resultado en `integrity` (`"verified"`, `"fallback"` o
`null`). El manifiesto sigue sirviendo, además, para auditar el origen del contenido.

Se puede usar el SHA del manifiesto como clave de caché (issue #241): cada vez que el SHA
cambia, la caché se invalida automáticamente, evitando servir datos obsoletos cuando la
instantánea se regenera.

Desde la issue #277, junto al `manifest.json` se commitea `model-router/data/manifest.pin.json`,
un fichero minúsculo (`{ schema, algorithm, target, sha256 }`) que guarda el SHA-256 del propio
manifiesto. Rompe el par *tofu* instantánea+manifiesto: como `enrichment.mjs` valida la copia
remota contra un digest que llega por el canal mutable (`main`), quien controle ese canal podría
reescribir las dos mitades de la comprobación. El pin es una referencia que no viaja por ese canal:
el loader exige que el manifiesto descargado hashée al valor del pin *antes* de aceptar su digest de
la instantánea. `scripts/build-data.mjs` regenera manifiesto y pin juntos en la misma PR revisada que
abre `refresh-data.yml` (ciclo semanal, `cron: 17 5 * * 1`), así que el pin es determinista a partir de
los bytes del manifiesto y no lleva marca de tiempo propia: una ejecución sin cambios upstream escribe
cero líneas de diff, igual que el manifiesto. `node scripts/build-data.mjs --verify` comprueba además
que pin↔manifiesto están de acuerdo; si discrepan, el *verify* falla y el runtime rechazaría cada fetch
legítimo.

Para que el drift no quede invisible entre releases, `.github/workflows/integrity-schedule.yml` ejecuta
**a diario** (`cron: 37 6 * * *`) el `scripts/check-release-integrity.mjs` sin `--scope-to` sobre `main`,
con el historial completo y todas las etiquetas. Emite una anotación `::error::` por cada anomalía detectada
(etiquetas huérfanas, etiquetas movidas al árbol equivocado, un commit de bump sin su etiqueta o su sección
de CHANGELOG) para que los hallazgos se vean en la UI de Actions, no solo en el log crudo. Es de solo lectura:
nunca escribe, commitea, pushea ni abre PR. Su función es restaurar la visibilidad del gate *post-push* de
`release.yml`, que desde #270 va acotado a la versión que subió cada run y por eso ya no se pone rojo ante
drift externo por sí solo.

Desde la issue #292 esa degradación deja de ser silenciosa. Cada rechazo de
`fetchVerifiedSnapshot` (fallo de la pareja, manifiesto ilegible, manifiesto sin digest,
desajuste del pin, digest que no cuadra, instantánea sin modelos) escribe **una única**
línea por `console.warn` con la causa concreta:

```
[model-router] Falling back to existing catalog (snapshot digest did not match the manifest)
```

El motivo también queda en el resultado del loader (`fallbackReason`) y se ofrece al host
mediante el hook opcional `onFallback`, que la extensión replica en el log de sesión con
nivel `warning`. Además `loadEnrichment` expone `snapshotInfo`, que describe la copia que
se está sirviendo de verdad: `source`, `integrity`, `fallbackReason`, `sha256` (digest de
los bytes en uso), `bytes`, `generatedAt`, `ageMs`, `ttlMs` y `expired`. `/catalog` lo
devuelve en el cuerpo como `catalog.snapshot`, junto a las cabeceras `no-store` de siempre,
para que un cliente pueda comprobar integridad y antigüedad sin adivinarlas. El camino
feliz no emite ningún aviso y no cambia su comportamiento.

### Filtro por fabricante y selección de modelos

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

### Pestaña 3D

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

## Instalación

### Opción A — desde la app (recomendada)

Pídele al agente de Copilot que instale la extensión desde esta carpeta del repo:

```
Instala esta extensión: https://github.com/svg153/copilot-model-router/tree/main/model-router
```

### Opción B — script

```powershell
git clone https://github.com/svg153/copilot-model-router.git
cd copilot-model-router
./install.ps1
```

### Opción C — manual

Copia la carpeta `model-router/` dentro de `%USERPROFILE%\.copilot\extensions\`
(o `$COPILOT_HOME\extensions\` si defines esa variable) y recarga las extensiones.

### Releases

Cada merge a `main` que modifica `model-router/` publica automáticamente una release
`vX.Y.Z` (workflow `release.yml`): sube la versión de `package.json`, etiqueta el commit
y adjunta un zip con `model-router/`, `install.ps1` y `package.json`. Para instalar esa
versión exacta:

```powershell
$tag = "v1.0.1"  # sustitúyelo por la versión que quieras instalar
gh release download $tag --repo svg153/copilot-model-router --pattern "*.zip"
Expand-Archive "model-router-$tag.zip" -DestinationPath release
cd release
./install.ps1
```

`--repo` hace la descarga independiente del directorio de trabajo: funciona
fuera de un clone y nunca resuelve el repo equivocado.

El histórico completo de versiones está en [CHANGELOG.md](CHANGELOG.md): `release.yml`
añade automáticamente la sección de cada release nuevo con un commit a `main` marcado
`[skip ci]` (para no re-disparar los workflows de CI).

*EN:* The full version history lives in [`CHANGELOG.md`](CHANGELOG.md), kept in sync
automatically: after every release, `release.yml` prepends the new section and commits
it to `main` with a `[skip ci]` message so CI is not retriggered.

Si un paso posterior al bump falla, la misma workflow revierte la release entera:
borra tag y release y **revierte el commit de bump con `git revert`** — nunca
reescribiendo la historia de `main` — para que no quede drift entre `package.json`,
las tags y CHANGELOG (issue #211).

*EN:* If a post-bump step fails, the workflow rolls the whole release back: it deletes
the tag/release and **reverts the bump commit with `git revert`** — never by rewriting
`main`'s history — so no drift is left between `package.json`, the tags and CHANGELOG
(issue #211).

Los workflows y el gate de integridad de releases están protegidos por
[`.github/CODEOWNERS`](.github/CODEOWNERS) (`@svg153`). El procedimiento
recomendado de protección de rama para que ese gate sea real (requerir review
de CODEOWNERS en `.github/workflows/*` y `scripts/check-release-integrity.mjs`)
está en [`docs/branch-protection.md`](docs/branch-protection.md).

Desde la issue #230 esa protección además es aplicable y verificable desde la
línea de comandos, sin dependencias:

```bash
node scripts/apply-branch-protection.mjs --dry-run   # informa el gap (solo GET)
node scripts/apply-branch-protection.mjs --apply     # PUT + verificación post-apply
```

`npm run apply:branch-protection` es el alias del dry-run. Los
`required_status_checks.contexts` se enumeran de los check-runs reales de un PR
con CI (`lint`, `release-integrity` y las cuatro patas de la matriz de `test`);
el script sale 0 en dry-run aunque falte la regla y sale 1 si `--apply` no
consigue que el `GET` posterior coincida con el payload.

*EN:* The workflows and the release integrity gate are owned via
[`.github/CODEOWNERS`](.github/CODEOWNERS) (`@svg153`). The recommended branch
protection procedure that turns that ownership into a real gate (require a
CODEOWNER review for `.github/workflows/*` and
`scripts/check-release-integrity.mjs`) lives in
[`docs/branch-protection.md`](docs/branch-protection.md).

Since issue #230 the same protection is also applicable and verifiable from the
command line, with no dependencies:
`node scripts/apply-branch-protection.mjs --dry-run` (read-only, reports the gap
and exits 0 even when the rule is missing) and `--apply` (PUT followed by a
verification GET; exit 0 only if both agree). `npm run apply:branch-protection`
is the dry-run alias. The required status-check contexts are enumerated from the
real check-runs of a CI-covered pull request (`lint`, `release-integrity` and the
four `test` matrix legs).

## Uso

Abre el panel **Model Router** desde el canvas, cambia lo que quieras y pulsa
**Aplicar routing**. Se guarda en `artifacts/routing.json` dentro de la carpeta de la
extensión y se aplica inmediatamente a la sesión. **Restaurar por defecto** vuelve a los
valores de fábrica.

Una vez escrito `routing.json`, el empuje de ajustes a la sesión viva y la difusión SSE a
las ventanas abiertas son pasos *posteriores a la persistencia*. Si uno de ellos falla, el
guardado ya es real: el servidor responde **200 con la revisión nueva** y un aviso
degradado (en lugar de un 500 que dejaría al cliente con una revisión vieja y provocaría un
412 espurio al reintentar). El fallo queda registrado en los **diagnósticos de enrutado** y
en el registro de la extensión, nunca en el cuerpo de la respuesta.

El panel se explica solo: la sección **Cómo funciona** resume qué es cada apartado y qué
afecta, y debajo de **Roles del workflow** y **Subagentes fijados** hay una lista con el
significado de *Effort* (presupuesto de razonamiento del modelo) y de cada valor de
*Enforcement* (`required` / `preferred` / `inherit`).

Los textos del README están en dos idiomas y ambos se validan en CI: `npm run
check:readme` verifica las cifras de `README.md` contra `meta.counts`, y `npm run
check:readme:i18n` verifica además que `README.en.md` tenga el mismo bloque generado y la
misma estructura de secciones mapeada (issue #231).

Invoke the four-stage workflow with:

```
plan-then-execute
args: {
  "task": "Implement the requested feature",
  "targets": ["optional execution unit"],
  "orchestrateModel": "...",
  "planModel": "...",
  "workerModel": "...",
  "verifyModel": "...",
  "verify": true
}
```

All model overrides are optional and default to the saved routing configuration.
Without `targets`, Orchestrate's decomposition targets become the Execute units.
The routing regression tests run with `npm test`, which delegates to
`node --test model-router/test/` (the whole directory; see `package.json`).
Static analysis runs with `npm run lint` (`eslint . --max-warnings 0`, issue #199):
a correction-only rule set — the JavaScript recommended rules minus formatting,
enumerated in `eslint.config.mjs` — over the repo's own `.mjs`/`.js`, with
`node_modules/`, `model-router/data/`, `model-router/vendor/`, the generated
`__golden__/` pins and the renderer fixtures excluded. A `lint` job in
`.github/workflows/test.yml` gates every PR with it. There is deliberately no
formatter: `npm run lint` never complains about style.
After an intentional, reviewed renderer change, regenerate the pinned golden
HTML with `npm run goldens:update -- --yes` (`scripts/update-goldens.mjs`,
issue #261). Each `renderer/client-*.mjs` module gets its own
`__golden__/client-*.js` pin, and the suite fails if a client module is added
without one or if `update-goldens.mjs` stops regenerating it. Rewriting a golden
is always a deliberate act: without `--yes` (or `UPDATE_GOLDENS=1`) the script
exits 1 and writes nothing, `npm run goldens:check` only reports drift, and
`.github/workflows/test.yml` runs that check — so a plain `npm test` still fails
on drift instead of healing it. `npm run regen-golden` survives only as a
deprecated alias that forwards to the same guarded script. The full golden-file
workflow — commands, the CI gate and the regeneration steps — lives in
`docs/golden-files.md`.

Beyond the unit suite, `npm run e2e` boots the **real** loopback server on an
ephemeral `127.0.0.1` port with a throwaway `COPILOT_HOME` and drives the full
flows over HTTP: router save, config save, router apply (model pins), undo, the
412 optimistic-concurrency conflict, the 400 ClientError contract, the token
guard (`403` without `X-Router-Token`, and — since #197 — `403` on `GET /events?token=`
whose anonymous requests also never consume an SSE slot), a sanitized `GET /catalog`, and the
canvas HTML (`BOOT.routerToken` plus all eight `client-*.mjs` modules embedded).
It prints `ok N/N` and exits non-zero on any failure, never touches your real
files, and never logs the token. Teardown is best-effort: closing the server and
removing the temp home retry, then warn — a locked directory (Windows `EBUSY`)
can no longer turn a passing run red. `node scripts/smoke.mjs` (`npm run smoke`)
is only a syntax check — this e2e run is the functional gate.

`npm run e2e:renderer` adds the client half of the loop: `CLIENT_ROUTERS` is
mounted in a `vm` sandbox (the same globals the canvas provides) and driven
against the same real loopback server. Ten flows: undo without a prior
snapshot (400 + server reason), saving a new router (list and revision
resync, `originalName` omitted), rename via save (`originalName` sent and the
old router file retired, #146), undo of that rename, the undo marker following the
snapshot stack until it runs out (#166), delete, a 412 delete that
adopts the server's conflict payload, apply (role pins updated, `routersRevision`
untouched per #102), a degraded apply (200 + warning shown as `warn`, #120), and
apply with unsaved changes opening the confirmation modal (#119). Six more mount
`CLIENT_CORE` + `CLIENT_ACTIONS` (#165): saving config (state, revision, disk and
the undo bar in sync), a 412 on save that adopts the server payload and lets the
conflict modal discard local changes, the UI-language toggle (`UI_LANG`,
`mr-lang`, translated dynamic text), reset-to-defaults (review modal, write only
on confirm, `baseRevision` protected per #102), catalog/data refresh (fallback vs
live), and a degraded save followed by an English undo (#120 + #142).

## Configuración

`model-router/artifacts/routing.json` es el estado guardado. Si el archivo falta o
está corrupto, se usan los valores por defecto de `routing.mjs`, así que un JSON roto
nunca rompe una ejecución.

Antes de cada escritura se guarda una copia del estado anterior en
`artifacts/routing.json.bak`, y esa copia solo se sobrescribe si el archivo actual se
puede leer y parsear. Es decir: un JSON roto **nunca** puede pisar una copia buena.
Si al leer `routing.json` hay un error (que no sea "no existe") o el JSON no parsea,
se recupera automáticamente el `.bak` en lugar de caer a los valores por defecto, así
que un *Restaurar por defecto* accidental o un archivo corrupto se puede deshacer a
mano copiando el `.bak` sobre el `.json`.

Opcionalmente, `COPILOT_ROUTER_FSYNC=1` refuerza cada escritura atómica: el fichero
temporal se sincroniza a disco (en Windows, `FlushFileBuffers`) antes del `rename`,
así que un corte de luz no puede dejar un destino cuyos bytes nunca llegaron al
disco. Cuesta una vuelta extra al disco por guardado, por eso viene desactivado: sin
la variable —o con cualquier valor que no sea exactamente `1`— se mantiene el camino
rápido `writeFile` + `rename` de siempre (issue #164).

Los dos endpoints de deshacer comparten semántica (issue #141): `POST /undo`
(`routing.json`) y `POST /routers/undo` (`routers/`) responden `400` con un mensaje
`ClientError` legible tanto cuando no hay copia anterior como cuando la copia ya
coincide con el estado actual (no-op), en lugar de devolver un `200` en silencio sin
haber cambiado nada. El canvas muestra ese aviso en rojo y no marca un éxito falso.

Renombrar un router existente (`POST /routers/save` con `originalName`, issue
#146) borra el fichero anterior en vez de dejarlo huérfano: ambos nombres se
validan con el mismo regex que cualquier guardado antes de cualquier
`join`/`unlink`, y el deshacer del renombrado restaura el nombre viejo y
elimina el nuevo en el mismo paso. El servidor deja un sidecar `.last-rename`
(sin extensión `.json`, así que invisible para el listado) en `routers.bak/`;
un snapshot posterior lo limpia, de modo que nunca borra un fichero que él no
creó.

El historial de `routers/` es una pila acotada a 10 snapshots (issue #166). Cada
nivel vive en `routers.bak/undo-<id>/` con su ficha `.meta` (`kind`, `timestamp` y la
revisión de la carpeta que restaura) y, si el cambio fue un renombrado, su propio
`.last-rename`; la copia plana que escribían las versiones anteriores directamente en
`routers.bak/` se lee como el nivel más viejo y se deshace con la semántica de un solo
paso de siempre, así que actualizar no pierde un backup existente. La pila no usa un
fichero de índice: se deduce de listar el directorio, de modo que un nivel a medias
cuesta como mucho un deshacer y nunca oculta el resto. `GET /routers` y cada mutación
devuelven `undos` (cuántos deshaceres quedan), el botón **Deshacer** consume un nivel
por pulsación y el marcador de la pestaña lo refleja; al agotarse la pila el endpoint
responde `400`. La primera creación con la carpeta `routers/` vacía y sin historial
previo es la única que no apila nivel: no hay estado anterior que capturar, así que
queda fuera del alcance del deshacer.

EN: The `routers/` history is a stack bounded to 10 snapshots (issue #166). Each level
lives in `routers.bak/undo-<id>/` with its own `.meta` record (`kind`, `timestamp` and
the directory revision it restores) and, when the mutation was a rename, its own
`.last-rename` sidecar; the flat backup older versions wrote straight into
`routers.bak/` is read as the oldest level and undone with the original single-step
semantics, so upgrading never strands an existing backup. The stack has no index file:
it is derived by listing the directory, so a half-written level costs at most one undo
step and can never hide the rest. `GET /routers` and every mutation return `undos` (how
many undos remain), the **Undo** button pops one level per press and the tab marker
follows it; once the stack runs out the endpoint replies `400`. The only case that
pushes no level is the very first router created over an empty `routers/` folder with no
prior history: there is no earlier state to capture, so that creation is not undoable.

EN: Both undo endpoints share the same semantics (issue #141): `POST /undo`
(`routing.json`) and `POST /routers/undo` (`routers/`) reply `400` with a readable
`ClientError` message both when there is no previous copy and when the copy already
matches the current state (a no-op), instead of silently returning `200` with nothing
changed. The canvas shows that notice in red and never reports a false success.

EN: Renaming an existing router (`POST /routers/save` with `originalName`, issue
#146) removes the previous file instead of leaving it orphaned: both names are
validated with the same regex as any save before any `join`/`unlink`, and undoing
the rename restores the old name and deletes the new one in the same step. The
server leaves a `.last-rename` sidecar (no `.json` extension, so invisible to the
listing) in `routers.bak/`; a later snapshot clears it, so it can never delete a
file it did not create.

EN: Optionally, `COPILOT_ROUTER_FSYNC=1` hardens every atomic write: the tmp file
is synced to disk (`FlushFileBuffers` on Windows) before the rename, so a power
loss cannot leave a target whose bytes never reached the platter. It costs one
extra disk round-trip per save, which is why it is off by default; without the
variable —or with any value other than exactly `1`— writes keep the usual fast
`writeFile` + `rename` path (issue #164).

El parser tolera un BOM UTF-8 inicial (`\uFEFF`). No es un detalle menor: `JSON.parse`
lo rechaza, y hay editores y herramientas de Windows que lo añaden sin avisar. Sin esa
tolerancia, un archivo perfectamente válido se interpretaba como corrupto y el panel
lo sustituía por los valores por defecto en la siguiente escritura.

Al guardar, cargar o restaurar, cada ID de modelo se normaliza contra el catálogo: un
ID sin prefijo de proveedor (`qwen3.8-flash`) se persiste como su ID canónico
`<proveedor>/qwen3.8-flash` cuando **exactamente un** modelo del catálogo lo tiene. Un
ID ya prefijado nunca se remapea a otro proveedor (cambiaría quién factura), y un ID
ambiguo o desconocido se deja tal cual. La carga corrige solo en memoria: el archivo
en disco no se reescribe hasta el siguiente guardado. Sin catálogo disponible, nada
cambia.

### Fijación permanente sin la extensión

El comando `copilot config` **no** puede escribir estos ajustes (responde *"Edit
settings.json directly"*). La forma persistida, verificada contra el CLI, es:

```json
"subagents": {
  "agents": {
    "explore": { "model": "<id>", "effortLevel": "low", "modelPolicy": "required" }
  },
  "maxConcurrency": 4
}
```

Dentro de una sesión, `/subagents` es la vía interactiva.

### Auto

`Auto` no tiene umbral configurable, pero sí perfil de enrutado:

```powershell
copilot config autoTier efficiency
```

`efficiency` hace que `Auto` prefiera modelos baratos en lugar de escalar.

### Otro proveedor

Los modelos del proveedor externo se detectan por la forma de su id (`<uuid>/model` o
`<hostname>/model`), así que no hay que configurar ningún id. Lo único configurable es el
**nombre visible** del grupo, en `providerLabels` dentro de `artifacts/routing.json`:

```json
"providerLabels": {
  "copilot": "GitHub Copilot",
  "<id-del-proveedor>": "Mi proveedor"
}
```

Si no le asignas nombre, el panel muestra el id truncado: los UUID se renderizan como
`BYOK · a1b2c3d4` y los nombres largos como `BYOK · hostname…`; una etiqueta vacía se
renderiza como `BYOK · (sin etiqueta)`. Desde el panel, en la
pestaña **Catalog**, la columna "label" muestra el id opaco de estos grupos y un botón
de ✎ pre-llenado para nombrarlos; también puedes ver el id completo haciendo clic
en el texto truncado.

En una máquina nueva se puede sembrar sin editar el JSON:

```powershell
setx MODEL_ROUTER_PROVIDER_ID "<id-del-proveedor>"
setx MODEL_ROUTER_PROVIDER_LABEL "Nombre visible"
```

### Cadenas de fallback

Cada rol y subagente puede tener una lista de modelos secundarios (`fallback`). **No existe reintento automático del runtime**: la cadena se proyecta como permiso dentro de la política que recibe la sesión (`policyProse`), que añade «si no responde, puedes usar: …» junto al modelo fijado. El agente decide usarla cuando el principal falla o no está disponible. Se configuran desde el panel en la pestaña **Routing** (sección "fallback" bajo cada modelo) o manualmente en `routing.json`:

```json
"roles": {
  "orchestrate": {
    "model": "deepseek-v4-flash",
    "fallback": ["glm5.3-flash", "qwen3.8-flash"],
    "effort": "high"
  }
},
"subagents": {
  "agents": {
    "explore": {
      "model": "qwen3.8-flash",
      "fallback": ["deepseek-v4-flash"],
      "effortLevel": "low",
      "modelPolicy": "required"
    }
  }
}
```

## Seguridad del servidor loopback

El panel habla con un servidor HTTP efímero solo en `127.0.0.1`. El modelo de
amenaza completo del token por instancia (qué protege, qué no y cómo lo maneja el
renderer sin exponerlo) está documentado en
[`docs/token-threat-model.md`](docs/token-threat-model.md) (ES/EN, issue #219).
Sus protecciones:

- **POST protegidos con token**: las escrituras de `routing.json`, los ficheros de
  `routers/` (un `.json` por router; no existe un `routers.json` consolidado) y
  reset/undo solo cambian si la petición hace eco del token por instancia
  (`X-Router-Token`) que el HTML del canvas recibe en `BOOT.routerToken`.
- **Alcance del 412 de concurrencia optimista (issue #182)**: las mutaciones de
  `routing.json` y de `routers/` se serializan con un mutex de promesas **dentro de
  cada proceso** del servidor (#167): dos escrituras concurrentes del mismo proceso
  con la misma `baseRevision` nunca se pisan, exactamente una gana y el resto recibe
  412. **No existe lock file entre procesos**: cada ventana del canvas arranca su
  propio servidor loopback apuntando al mismo directorio de artefactos, así que dos
  procesos distintos pueden pasar ambos la comprobación de revisión dentro de la
  ventana leer-escribir y el segundo puede pisar al primero sin 412. La protección
  cross-process es de mejor esfuerzo (se detecta lo que ya estaba en disco cuando se
  comprueba la revisión, no lo que se cruza justo después). Se documenta en lugar de
  bloquearse con un fichero de lock porque no hay ningún test de dos procesos que
  demuestre una pisada reproducible, y un lock obsoleto (proceso matado sin limpiar)
  añadiría un fallo nuevo peor que la carrera estrecha que cerraría. El mismo alcance
  tiene `reconcileRouters()`, que liquida journals de renombrado escritos por otro
  proceso a mitad de operación.
  EN: scope of the optimistic-concurrency 412 (issue #182). Mutations of
  `routing.json` and `routers/` are serialised by a promise mutex **within each
  server process** (#167): two concurrent writes with the same `baseRevision` in one
  process can never clobber — exactly one lands, the rest get 412. There is **no
  cross-process lock file**: every open canvas instance boots its own loopback server
  over the same artifacts directory, so two separate processes can both pass the
  revision check inside the read-then-write window and the second can silently
  overwrite the first. Cross-process protection is best-effort (a write already on
  disk when the revision is read is detected; one that lands just after the check is
  not). This is documented rather than locked with a file because no two-process test
  demonstrates a reproducible clobber, and a stale lock (a process killed before
  cleanup) would add a worse failure mode than the narrow race it would close. The
  same scope applies to `reconcileRouters()`, which settles rename journals another
  process wrote mid-operation.
- **`Cache-Control: no-store` en todas las respuestas GET/SSE dinámicas**
  (`/routing`, `/routers`, `/catalog`, `/data`, `/defaults`, `/events`, el HTML y
  los errores JSON): los datos de enrutado no quedan en cachés del webview ni de
  intermediarios. Única excepción deliberada: `/vendor/*` (three.js estático, sin
  datos sensibles) sigue cacheable 24 h.
- Los GET **no** exigen token a propósito: la propia página HTML —que es quien
  contiene el token— se sirve sin autenticación, por lo que un token en GET no
  elevaría la barra frente a un proceso local pero sí complicaría el cliente. Única
  excepción: `/events`, que sí lo exige desde #197 (ver el siguiente punto), porque
  allí lo que se protege no es la confidencialidad de un dato sino las 4 plazas del
  stream. La mitigación del resto de GET es `no-store` más las defensas de transporte.
- **Autenticación del stream SSE (issue #197)**: `/events` exige el token por
  instancia como query param `?token=...` (`EventSource` no puede enviar headers
  custom) y lo valida con la misma comparación *timing-safe* que usa el header
  `X-Router-Token` de los POST. La comprobación es lo primero del handler, **antes**
  de contabilizar conexiones: una petición sin token, con token vacío o equivocado
  recibe un **403** limpio (con `no-store`, sin CORS, no es `text/event-stream` y su
  cuerpo no devuelve el valor recibido) y **no consume ninguna de las 4 plazas**.
  Antes de #197 cualquier proceso loopback podía abrir 4 streams inactivos y dejar el
  canvas con un 503 permanente, agravado por el *backoff* de ~60 s introducido en
  #177. El renderer (`client-actions.mjs`) compone la URL con `sseUrl()`, es decir
  `/events?token=<BOOT.routerToken>`, y lo conserva también en las reconexiones con
  *backoff*. El token nunca se registra: el formateador de logs del servidor
  (`formatErrorForLog` → `redactToken`) sustituye `?token=...` y `&token=...` por
  `token=<redacted>` en nombre, mensaje y stack, de modo que una URL con credenciales
  citada por un error no acaba en el log local.
  EN: SSE stream authentication (issue #197). `/events` requires the per-instance
  token as a `?token=...` query param (`EventSource` cannot send custom headers) and
  validates it with the same constant-time comparison used for the `X-Router-Token`
  header on POSTs. The check is the first thing in the handler, **before** any slot
  accounting: a request with no token, an empty one, or a wrong one gets a clean
  **403** (no-store, no CORS, not a `text/event-stream`, and its body never echoes
  what was sent) and **does not consume any of the 4 slots**. Before #197 any loopback
  process could park 4 idle streams and leave the canvas on a permanent 503, made
  worse by the ~60 s *backoff* introduced in #177. The renderer (`client-actions.mjs`)
  builds the URL with `sseUrl()`, i.e. `/events?token=<BOOT.routerToken>`, and keeps it
  on *backoff* reconnects too. The token is never logged: the server log formatter
  (`formatErrorForLog` → `redactToken`) replaces `?token=...` and `&token=...` with
  `token=<redacted>` in the name, message and stack, so a credentialed URL quoted by an
  error cannot end up in the machine-local log.
- **Endurecimiento del stream SSE (issue #163, corregido en #177)**: `/events`
  admite como máximo **4 conexiones simultáneas** por instancia del servidor; la
  quinta y siguientes **autenticadas** se rechazan con un **503** limpio (con
  `no-store`, sin CORS,
  sin credenciales) sin tocar a las clientes ya conectadas (sin token el rechazo es
  el 403 de #197, previo a la cuenta de plazas). Antes se respondía
  **429** como `text/event-stream` con un frame `retry: 30000`, pero eso era
  engañoso: según la spec de EventSource cualquier status distinto de 200 es un
  error **fatal** (la fuente pasa a CLOSED, el cuerpo no se parsea y no hay
  reconexión automática), así que una pestaña rechazada con un
  `new EventSource("/events")` pelado (sin token y sin *backoff*) se quedaba **muerta para siempre**. Ahora el
  servidor se limita a señalar "vuelve más tarde" con el 503, y el *backoff*
  vive en el cliente (`client-actions.mjs`): reintento exponencial (1 s, 2 s, 4 s…
  con tope ~60 s) que se reinicia tras una apertura correcta. En la conexión
  normal el stream sí abre con `retry: 3000` (reconexión tranquila tras una caída
  por reinicio o proxy). Cada stream emite un comentario de heartbeat `: ping`
  cada ~20 s (los clientes SSE lo ignoran; mantiene vivos los proxies intermedios
  y detecta clientes muertos: el write que falla libera la plaza al momento). La
  limpieza es garantizada en `req.on("close")`, `error` y cierre del servidor: se
  libera la plaza y se cancela el intervalo, sin fugas de sockets ni de timers.
  EN: SSE stream hardening (issue #163, fixed in #177). `/events` allows at most
  **4 concurrent connections** per server instance; further **authenticated** ones are
  refused with
  a clean **503** (no-store, no CORS, no credentials) while live clients keep
  receiving broadcasts (without a token the refusal is the earlier #197 **403**, before
  any slot counting). It used to answer **429** as a `text/event-stream` with a
  `retry: 30000` frame, but that was misleading: per the EventSource spec any
  status other than 200 is a **fatal** error (the source goes CLOSED, the body is
  never parsed and there is no automatic reconnect), so a rejected tab opened with
  a bare `new EventSource("/events")` (no token, no *backoff*) stayed **dead forever**. Now the server only
  signals "try again later" with the 503, and the backoff lives in the client
  (`client-actions.mjs): exponential retries (1s, 2s, 4s… capped at ~60s) that
  reset after a successful open. On a normal connection the stream still opens
  with `retry: 3000` (a calm reconnect after a restart or proxy blip). Each stream
  sends a `: ping` heartbeat comment every ~20 s (ignored by SSE clients; keeps
  intermediaries alive and detects dead ones — a failing write frees the slot
  immediately). Cleanup is guaranteed on `req.on("close")`, response `error` and
  server close: the slot is released and the interval cancelled, with no socket or
  timer leaks.
- **Desistencia de reconexión y sincronización del banner (issues #214/#236)**: el
  renderer desiste de reconectar tras rechazos repetidos de token obsoleto (issue #214),
  evitando bucles infinitos de reconexión fallidas. Cuando el servidor cambia de estado
  y los streams SSE quedan obsoletos, el renderer sincroniza el banner de estado con el
  DOM real (issue #236), evitando duplicados o textos desactualizados.
  EN: the renderer gives up reconnecting after repeated rejections of stale tokens
  (issue #214), avoiding infinite failed-reconnect loops. When the server changes state
  and SSE streams go stale, the renderer syncs the status banner with the real DOM
  (issue #236), preventing duplicates or outdated text.
- **Cancelación del backoff SSE al cerrar la página (issue #194)**: el backoff de
  #177 dejaba un `setTimeout` de reconexión en el aire cuando se cerraba el panel,
  con su `EventSource` viva asociada. `connectEvents` ahora registra handlers de
  `pagehide` y `unload` que cancelan el timer pendiente y cierran la fuente, y
  marcan el cierre para que un `onerror` tardío no rearma nada. Como `pagehide`
  también dispara al entrar en el bfcache, un `pageshow` con `persisted` reabre el
  stream para no perder las actualizaciones en vivo. Fuga menor, pero evitable.
  EN: the #177 backoff left a pending reconnect `setTimeout` (and its live
  `EventSource`) behind when the panel closed. `connectEvents` now handles
  `pagehide` and `unload` to clear the pending timer and close the source, and
  flags the page as leaving so a late `onerror` cannot re-arm the backoff. Because
  `pagehide` also fires on bfcache entry, a `pageshow` with `persisted` reopens the
  stream so live updates are not lost.
- **Anti DNS-rebinding**: se rechaza cualquier `Host` que no sea
  `127.0.0.1:<puerto>`. **Sin CORS**: ninguna página de otro origen puede leer
  respuestas. **CSP** con `frame-ancestors 'none'`: el canvas no puede ser
  incrustado por páginas externas.
- **Contrato de errores sanado (issues #108/#116/#120)**: al canvas solo llegan los
  mensajes del conjunto cerrado `ClientError` (validación → 400; conflicto de
  revisión → 412 con `conflict: true` y el estado actual). Un fallo inesperado en el
  propio guardado responde un **500 genérico** —«Error interno del servidor. Revisa el
  registro de la extensión.»— y el detalle va **solo** al log de la extensión
  (`logError`), nunca al JSON del canvas: no se filtran rutas absolutas, códigos
  errno ni configuración interna. Ese log queda **recortado por defecto** a
  `nombre: mensaje` con las rutas absolutas saneadas (issue #144); define
  `MODEL_ROUTER_DEBUG_STACK=1` para restaurar el stack completo en el log local
  (opt-in explícito, solo para diagnóstico).
  Excepción deliberada (issue #120): si `routing.json` ya quedó escrito y falla un
  paso *post-persistencia* (empuje de ajustes a la sesión viva o difusión SSE), el
  guardado es real, así que el servidor **no** responde 500: devuelve **200 con la
  revisión nueva** y un `degradedWarning` bilingüe (un código estable más un texto ES
  de respaldo que el canvas traduce al idioma de la UI), y registra el fallo en los
  **diagnósticos de enrutado**.

EN: Sanitized error contract (issues #108/#116/#120). Only curated `ClientError`
messages reach the canvas — validation failures as 400, revision conflicts as 412
with `conflict: true` plus the current state. An unexpected failure during the save
itself replies with a generic 500 ("Error interno del servidor. Revisa el registro de la
extensión.") while the detail goes **only** to the machine-local extension log via
`logError`, never into the canvas JSON: absolute paths, errno codes and internal
configuration never leak. That log is **truncated by default** to `Name: message`
with absolute paths scrubbed (issue #144); set `MODEL_ROUTER_DEBUG_STACK=1` to
restore the full stack in the local log (explicit opt-in, diagnostics only). Deliberate exception (issue
#120): once `routing.json` is on disk, a failure in a *post-persist* step (pushing
settings to the live session, or the SSE broadcast) is a real write, so the server does
NOT answer 500 — it returns **200 with the fresh revision** plus a bilingual
`degradedWarning` (a stable code and a Spanish fallback the canvas renders in the UI
language), and records the failure in the routing diagnostics. Test command note: run
the suite with `npm test` (`node --test model-router/test/`).

ES: además de las pruebas unitarias, `npm run e2e` arranca el **servidor real**
en un puerto efímero `127.0.0.1` con un `COPILOT_HOME` temporal y recorre de
extremo a extremo por HTTP: guardar router, guardar configuración, aplicar router
(fijación de modelos), deshacer, el conflicto 412 de concurrencia optimista, el
`ClientError` 400, el guardián de token (`403` sin `X-Router-Token` y, desde #197,
`403` también en `GET /events?token=` sin consumir plazas SSE), un
`GET /catalog` saneado y el HTML del canvas (`BOOT.routerToken` más los ocho
módulos `client-*.mjs` incrustados). Imprime `ok N/N` y sale con código distinto
de cero si algo falla; nunca toca tus archivos reales ni registra el token.
La limpieza es de lo mejor posible: cerrar el servidor y borrar el
`COPILOT_HOME` temporal reintentan y avisan, sin fallar; un directorio bloqueado
(`EBUSY` en Windows) ya no puede poner roja una tanda verde.
`npm run smoke` solo comprueba sintaxis: esta suite e2e es el gate funcional.

ES: el análisis estático se lanza con `npm run lint` (`eslint . --max-warnings 0`,
issue #199): un conjunto de reglas de corrección — las recomendadas de JavaScript
sin formato, enumeradas en `eslint.config.mjs` — sobre los `.mjs`/`.js` propios
del repo, dejando fuera `node_modules/`, `model-router/data/`,
`model-router/vendor/`, los `__golden__/` generados y los fixtures del renderer.
Un job `lint` en `.github/workflows/test.yml` lo ejecuta en cada PR. No hay
formateador a propósito: `npm run lint` nunca se queja del estilo.

`npm run e2e:renderer` añade la mitad cliente del bucle: `CLIENT_ROUTERS` se
monta en un sandbox `vm` (con las mismas globales que provee el canvas) y se
ejecuta contra el mismo servidor loopback real. Diez flujos: deshacer sin
versión previa (400 + motivo del servidor), guardar un router nuevo (resincroniza
lista y revisión, sin `originalName`), renombrar vía guardado (`originalName`
enviado y el fichero viejo retirado, #146), deshacer ese renombrado, el marcador
de deshaceres siguiendo la pila de snapshots hasta agotarla (#166), borrar, un
412 al borrar que adopta el payload de conflicto del servidor, aplicar (pines de
roles actualizados, `routersRevision` intacto según #102), un apply degradado
(200 + warning mostrado como `warn`, #120) y aplicar con cambios sin guardar
abriendo el modal de confirmación (#119). Seis más montan `CLIENT_CORE` +
`CLIENT_ACTIONS` (#165): guardar la configuración (estado, revisión, disco y la
barra de deshacer sincronizados), un 412 al guardar que adopta el payload del
servidor y permite descartar los cambios locales, el toggle de idioma (`UI_LANG`,
`mr-lang`, textos dinámicos traducidos), restaurar valores por defecto (modal de
revisión, escribe solo al confirmar, `baseRevision` protegida según #102), el
refresco de catálogo/datos (respaldo frente a directo) y un guardado degradado
seguido de un undo en inglés (#120 + #142).

### Timeout por solicitud y defensa anti *slow-client* (issue #278)

El servidor loopback aplica un timeout por petición para que un cliente lento o
estancado no pueda retener indefinidamente una conexión. La semántica es de
**solo inactividad** (*idle-only*): el temporizador se rearma con cada bloque de
bytes que entra por el socket (`req.setTimeout`), así que mide «tiempo sin
movimiento», no la duración total de la petición. Cuando vence, responde un
**408** con un cuerpo JSON saneado (`{ "error": "..." }`, sin ruta ni valores
internos del temporizador) y `Cache-Control: no-store`, y destruye el socket.
Umbral por defecto: 30 s de inactividad.

- **Las conexiones SSE (`/events`) quedan exentas a propósito**: el servidor deja
  `server.requestTimeout = 0` (el timeout nativo de Node deshabilitado) y el handler
  no arma el temporizador de inactividad en las respuestas `text/event-stream`, porque
  un stream en vivo está inactivo por diseño entre *heartbeats* y un timeout lo cortaría.
  La protección del stream vive en sus propias reglas: límite de 4 plazas, heartbeat
  `: ping` cada ~20 s y liberación en `close`/`error`.
- `headersTimeoutMs` (60 s) y `keepAliveTimeoutMs` (5 s) cubren además las fases de la
  conexión que ocurren antes de que exista un handler de petición (cabeceras lentas,
  keep-alive inactivo).
- **Qué debe hacer el cliente**: tratar el 408 como recuperable y reintentar. Una petición
  que quedó estancada no es un fallo de datos; el cuerpo es un JSON genérico, no un detalle
  interno que dependa de la ruta.

EN: Per-request timeout and slow-client defense (issue #278). The loopback server applies a
per-request timeout so a stalled client cannot hold a connection open indefinitely. The semantics
are **idle-only**: the timer re-arms on every chunk that arrives on the socket (`req.setTimeout`),
so it measures "time without movement", not total request duration. On expiry it answers **408**
with a sanitized JSON body (`{ "error": "..." }`, no path, no timer internals) and
`Cache-Control: no-store`, then destroys the socket. Default threshold: 30 s of inactivity. SSE
(`/events`) is deliberately exempt: the server keeps `server.requestTimeout = 0` and the handler
does not arm the idle timer for `text/event-stream` responses, since a live stream is idle by
design between heartbeats; the stream is protected instead by the 4-slot cap, the ~20 s `: ping`
heartbeat and release on `close`/`error`. `headersTimeoutMs` (60 s) and `keepAliveTimeoutMs` (5 s)
cover the pre-handler connection phases (slow headers, idle keep-alive). Clients should treat the
408 as recoverable and retry: a stalled request is not a data failure.

### Arquitectura modular del servidor (ronda 14)

En la ronda 14 el manejador monolítico de `server.mjs` (~781 líneas) se dividió en
módulos enfocados bajo `model-router/server/`, conectados por el punto de entrada
`model-router/server.mjs` (`startServer(deps)`), que cuña el token por instancia,
arma los límites de conexión, ejecuta el `reconcile()` de arranque y escucha en un
puerto efímero de `127.0.0.1`. El grafo de dependencias (la flecha significa
«importa a») es acíclico:

```mermaid
graph TD
    SRV["server.mjs — entrada: token, límites, listen"] --> RT["server/routes.mjs — despachador GET/POST"]
    SRV --> SSE["server/sse.mjs — difusión + /events"]
    SRV --> PERS["server/persistence.mjs — degradación post-persistencia"]
    SRV --> HTTP["server/http.mjs — primitivas HTTP + saneo"]
    RT --> SSE
    RT --> HTTP
    PERS --> SSE
    SSE --> HTTP
```

Responsabilidades de cada módulo:

- **`routes.mjs` — manejadores HTTP**: `createRequestHandler(ctx)` devuelve el
  `handle(req, res)` que aplica las guardas de transporte (`Host` → 403, token de
  POST → 403, temporizador de inactividad → 408) y despacha cada endpoint; delega
  `GET /events` en `sse.mjs`.
- **`sse.mjs` — Server-Sent Events**: `broadcastRouting` empuja el frame
  `event: routing` a los clientes vivos; `connect` abre `/events` con guardián de
  token (403), admisión por plazas (503, máx. 4) y heartbeat `: ping` (~20 s).
- **`persistence.mjs` — I/O de post-persistencia**: `notifyAfterPersist` ejecuta el
  empuje de ajustes y la difusión tras escribir `routing.json`; un fallo degrada a
  200 con `warning`/`warningCode` en lugar de responder 500 (issue #120).
- **`http.mjs` — primitivas compartidas**: `sendJson` (siempre `no-store`),
  `tokenMatches` (comparación en tiempo constante), `readBody` (límite 256 KiB) y
  el saneo de errores (`formatErrorForLog`, `redactToken`, `scrubPaths`).

Estrato de importación: `http.mjs` no depende de ningún otro módulo de
`server/*`; `sse.mjs` y `persistence.mjs` se apoyan sobre él; `routes.mjs` los
compone; `server.mjs` lo conecta todo (**http → sse/persistence → routes →
server**). El contrato completo del servidor (endpoints, códigos de estado,
`no-store`, `ClientError` y solución de problemas) se detalla en
[`docs/architecture.md`](docs/architecture.md).

EN: round 14 split the monolithic `server.mjs` handler (~781 lines) into focused
modules under `model-router/server/`, wired by the `model-router/server.mjs` entry
point (`startServer(deps)`), which mints the per-instance token, arms the
connection limits, runs the startup `reconcile()` and listens on an ephemeral
`127.0.0.1` port. The dependency graph (an arrow means "imports") is acyclic; the
same Mermaid diagram above applies. Module responsibilities:

- **`routes.mjs` — HTTP handlers**: `createRequestHandler(ctx)` returns the
  `handle(req, res)` that applies the transport guards (`Host` → 403, POST token →
  403, idle timer → 408) and dispatches each endpoint; it delegates `GET /events`
  to `sse.mjs`.
- **`sse.mjs` — Server-Sent Events**: `broadcastRouting` pushes the `event: routing`
  frame to live clients; `connect` opens `/events` with a token gate (403), slot
  admission (503, max 4) and a ~20 s `: ping` heartbeat.
- **`persistence.mjs` — post-persistence I/O**: `notifyAfterPersist` runs the
  settings push and the broadcast after `routing.json` is written; a failure
  degrades to a 200 with `warning`/`warningCode` instead of a 500 (issue #120).
- **`http.mjs` — shared primitives**: `sendJson` (always `no-store`),
  `tokenMatches` (constant-time compare), `readBody` (256 KiB cap) and the error
  sanitizers (`formatErrorForLog`, `redactToken`, `scrubPaths`).

Import layering: `http.mjs` depends on no other `server/*` module; `sse.mjs` and
`persistence.mjs` sit on top of it; `routes.mjs` composes them; `server.mjs` wires
everything (**http → sse/persistence → routes → server**). The full server
contract (endpoints, status codes, `no-store`, `ClientError` and troubleshooting)
lives in [`docs/architecture.md`](docs/architecture.md).

## Notas

- El catálogo es dinámico: si añades o quitas modelos en la app, el panel lo refleja
  al recargar. También puedes escribir a mano un id que no aparezca y se guardará igual.
- Fijar el modelo de los subagentes es lo que evita que `Auto` escale a premium: el
  umbral de `Auto` no es configurable, pero el trabajo delegado ya no pasa por él.
- Con `modelPolicy: "required"`, si el proveedor externo no está disponible el
  subagente falla en lugar de caer a un modelo premium. Cambia a `"preferred"` si
  prefieres degradar en vez de fallar.
- Las notas de benchmark son de terceros y **no** están alineadas con los precios del
  plan: sirven para ordenar modelos entre sí, no para predecir tu factura. En los
  modelos de Copilot, el precio que se muestra es el de API de referencia, no lo que
  te cobra la suscripción.
- `model-router/vendor/` lleva three.js 0.180.0 empaquetado para que la pestaña 3D
  funcione sin red. El build de módulos reexporta desde `three.core.min.js`, así que
  hacen falta los dos ficheros y se sirven desde el propio servidor local del panel.
- `model-router/data/models-enriched.json` es la instantánea que se commitea. No la
  añadas a `.gitignore`: es el respaldo que hace que el panel funcione recién instalado.
- The four workflow defaults include the provider-qualified model IDs listed above;
  no provider credentials are stored in the repository. A custom provider display
  name is saved only on the local machine in `artifacts/routing.json`.

## Runtime availability

| Capability | Copilot desktop app | Standalone Copilot CLI |
| --- | --- | --- |
| Canvas panel | ✅ | ❌ |
| Workflow `plan-then-execute` | ✅ | ✅, if the configured models are available |
| `onSessionStart` routing policy | ✅ | ✅ |
| `updateSubagentSettings` pins | ✅ | ✅ |

The desktop app and standalone CLI do not necessarily expose the same live model
catalog. A routing entry does not register a provider or make its models available:
the workflow uses the configured model ID and can fail before inference if the
runtime does not offer it. This session's `session.rpc.model.list()` returned only
GitHub Copilot models even though the app's provider settings contained the requested
provider/model records. The standalone CLI also rejected a requested model as
unavailable, so end-to-end inference through either runtime was not verified.

For standalone CLI BYOK, configure the provider and its models in
`~/.copilot/providers.json` (or set `COPILOT_PROVIDERS_CONFIG` to another config
file), then restart the CLI. Configure any provider-specific `COPILOT_PROVIDER_*`
settings required by your integration in the process environment. Keep credentials
private and never commit them. See
[Adding LLM models to GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models)
for the current provider configuration format.

The desktop app embeds the Copilot CLI, but the available providers can still vary
by session configuration. GitHub CLI (`gh`) does not choose the workflow models.

The workflow does not use `modelPolicy`: each `ctx.agent` call explicitly sets its
model, and `WorkflowAgentOptions` does not accept `modelPolicy`.

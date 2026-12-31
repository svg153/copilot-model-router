# copilot-model-router

Extensión de canvas para la app de escritorio **GitHub Copilot**: decide qué modelo
de IA se usa para cada tipo de tarea, para que el trabajo masivo no acabe en modelos
premium por culpa de `Auto`.

Read this in other languages: [ES](README.md) | [EN](README.en.md)

## Qué incluye

| Pieza | Qué hace |
| --- | --- |
| **Model Router** canvas | Configura el modelo y el esfuerzo de razonamiento de Orchestrate, Plan, Execute y Verify, y fija un modelo y una política de exigencia para cada subagente. |
| Catálogo de modelos | Se lee en vivo de la sesión, así que refleja tu plan y tus proveedores reales. |
| Pestaña **Comparativa** | Ranking de benchmarks públicos, gráfico calidad/precio, una recomendación por tipo de subagente, **filtros por fabricante y por modelo** y **coste estimado por modelo y router** (tokens × precio del catálogo; «n/a» si el precio falta o está incompleto). |
| Pestaña **3D** | Mapa tridimensional de los 70 modelos medidos (calidad, precio y velocidad) con marco de referencia, rejilla y etiquetas de eje. Arranca solo con los modelos que puedes elegir y tiene filtros propios por estimadas, sin precio y fabricante. Solo se carga al abrir la pestaña. |
| Workflow `plan-then-execute` | Orchestrate descompone la tarea y entrega objetivos; Plan crea un plan detallado; Execute trabaja en paralelo; Verify comprueba los resultados de forma independiente. |
| **Routers** guardados | Combina rutas con condiciones `when` al estilo de VS Code y fíjalas con «Aplicar router»; exporta e importa perfiles y deshace cambios desde el historial. |
| Trail de failover | Muestra el último resultado de enrutado con failover: qué modelo sirvió la petición, si se usó la cadena de fallback y los intentos. |
| Salud de routers (issue #890) | Sección «Salud» del panel de routers: drift de ids obsoletos, último failover, pins activos y métricas, sin trabajo extra en el hot path de routing. |
| Pestaña **Guía** | Guía de uso y fuentes de datos con un playground para la decisión de ruta del router en dry-run determinista. |
| Ajustes de subagentes | Se aplican a la sesión viva vía `session.rpc.tools.updateSubagentSettings`. |
| Bloque de política | Al iniciar sesión se inyecta `<model-routing-policy>` para que el agente enrute a propósito. |
| Instantánea de datos | `model-router/data/models-enriched.json`: fabricante, precio, notas de benchmark y velocidad de 279 modelos, regenerada cada semana por un GitHub Action. |

## Enrutado por defecto de los workflows

Los cuatro roles del workflow usan estos IDs de modelo por defecto. Siguen configurados
aunque el catálogo vivo actual no los liste; el workflow no sustituye silenciosamente por
otro modelo. El usuario puede anular cada modelo desde el canvas o desde los argumentos
del workflow.

| Etapa | Modelo | Esfuerzo de razonamiento |
| --- | --- | --- |
| Orchestrate | `deepseek-v4-flash` | `high` |
| Plan | `glm5.3-flash` | `max` |
| Execute | `qwen3.8-flash` | `low` |
| Verify | `mimo-v2.6-flash` | `medium` |

Orchestrate produce una descomposición de la tarea y objetivos para Plan únicamente; no
debe implementar cambios. Plan recibe el resumen de orquestación y los objetivos, y produce
un plan detallado listo para implementar. Cuando se proporcionan objetivos explícitos,
siguen siendo las unidades de Execute y también se incluyen en los objetivos de planificación.
Los objetivos orquestados deben ser autónomos y no solaparse dos a dos; los cambios
dependientes o en conflicto deben agruparse en un solo objetivo antes de que Execute ejecute
sus unidades en paralelo.

Los seis subagentes integrados (`explore`, `task`, `general-purpose`, `code-review`,
`research`, `security-review`) conservan su enrutado configurado de forma independiente.
Los ajustes de Orchestrate que falten en archivos `routing.json` antiguos se completan con
los valores por defecto sin reemplazar los ajustes existentes de Plan, Execute, Verify ni
los subagentes.

Restablecer el enrutado escribe los valores por defecto integrados y reemplaza los ajustes
de roles personalizados.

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
  de pisar el cambio ajeno. La serialización es **fiable entre procesos** desde #823:
  además del mutex intra-proceso (#167), `withRoutersLock` compone el lock file
  cross-process `${ROUTERS_DIR}.lock` (creación exclusiva `open(..., "wx")`, sonda de
  PID vivo, TTL anti-lock-obsoleto; mismo mecanismo que `routing.json` desde #523),
  así que cada ventana del canvas —su propio servidor loopback sobre el mismo `routers/`—
  espera el lock de quien escribe, revalida la revisión en el punto de commit y el
  perdedor recibe 412 de forma determinista (antes de #823 la protección entre
  procesos era de mejor esfuerzo, límite documentado en #182). El `baseRevision` que
  se envía es siempre la revisión de `routers/`: aplicar un router, que solo toca
  `routing.json`, no la altera.
- **Reordenar la prioridad (issue #746)**: los botones **▲ Subir** / **▼ Bajar** de cada
  tarjeta cambian el orden de la lista y lo persisten: cada router guarda un campo opcional
  `priority` (entero ≥ 0) y `GET /routers` ordena por él — los routers sin `priority`
  (los creados antes de esta feature o nunca reordenados) quedan después, en orden de
  fichero. El reorder se persiste por el mismo `POST /routers/save` con `baseRevision`
  encadenada (412 como siempre), así que solo se re-graban los routers cuyo orden cambió
  y cada paso queda en la pila de *undo*. Editar un router conserva su `priority`.
- **Historial append-only y métricas por router (issue #786)**: el servidor mantiene un
  registro append-only en memoria de cada cambio de routing exitoso (guardar/eliminar/deshacer
  routers, importación de perfiles, aplicar router y guardar/resetear/deshacer el routing) con
  rotación acotada: al superar el cap (por defecto 500 entradas, configurable con
  `ROUTING_HISTORY_MAX_ENTRIES`) se descartan las más antiguas (FIFO);
  los cambios fallidos nunca entran en el historial. Junto al registro cuenta métricas por router
  (`applyOk`, `applyFail`, `importOk`) más totales, donde `undoOk` solo vive en totales porque el
  *undo* no tiene identidad de router. `GET /routers/metrics` las expone de forma read-only como
  `{ history, metrics }` y, a diferencia del resto de GETs, exige `X-Router-Token`: sin token
  válido responde `401` y la respuesta lleva `Cache-Control: no-store`. El registro es
  **duradero** (issue #898): se persiste en `artifacts/routing-history.json` con escritura
  atómica y sobrevive a reinicios del servidor o la extensión; un fichero corrupto se
  pone en cuarentena (`routing-history.json.corrupt`) y el historial arranca vacío. La
  respuesta incluye `persistence: { persisted, entries, cap, file }`. Los contadores
  siguen siendo **puro estado en memoria por diseño** (issue #821): nunca se escriben
  en disco, así que un reinicio los pone a cero y `GET /routers/metrics` vuelve a
  servir `metrics` vacío, sin forma de recuperarlos tras el reinicio.
- **Export JSON del failover trail (issue #891)**: `GET /failover/export` sirve un
  payload JSON listo para análisis offline: el último trail de failover (el mismo que
  pinta el canvas), un histórico acotado de trails (`{ at, trail }`, rotación FIFO de 50
  entradas en memoria) y el historial de cambios de routing de #786/#898. Igual que
  `GET /routers/metrics`, exige `X-Router-Token` (sin token válido responde `401`) y la
  respuesta lleva `Cache-Control: no-store`. El parámetro opcional `limit` (entero
  positivo, clampado a 200; un valor inválido responde `400` con el código estable
  `failover-export-bad-limit`) recorta ambos historiales, y el payload nunca supera
  128 KB: si no cabe se descartan los trails más antiguos y, de seguir sin caber, el
  servidor responde `400` con `failover-export-too-large`. Todo el contenido ya viene
  saneado por `failover-trail.mjs` y por el historial de routing — en el export nunca
  hay texto de errores del proveedor ni secretos.
- **Sonda opcional de latencia para failover (issue #919)**: kill-switch opt-in
  `MODEL_ROUTER_LATENCY_PROBE=1` (por defecto OFF). Activada, el módulo puro
  `failover-latency.mjs` mide la latencia de cada modelo de la cadena de failover con
  timeout y registra las medidas en un snapshot acotado del trail store; el orden de
  failover se reordena por latencia ascendente y los modelos sin medida (timeout o
  error) conservan su posición estática — la sonda nunca bloquea la respuesta
  principal. Las medidas se exponen offline en el campo `latencies` de
  `GET /failover/export` (`{ model, latencyMs }`, sin texto del proveedor).
- **Comparador de modelos `GET /compare/models` (issues #943/#961/#979)**: endpoint
  protegido por token (`X-Router-Token`; `401` sin token válido, presupuesto 30/min y
  `Cache-Control: no-store`) que cruza el catálogo con la sonda de latencia: una fila
  por modelo con coste (`input`/`output`), `latencyMs` («n/d» mientras la sonda esté
  OFF) y `trend` agregado del anillo persistido de muestras (`latency-history.json`,
  issue #961). Desde #979 el campo `trend.recent` trae la cola del anillo (≤24
  latencias redondeadas, de la más antigua a la más reciente) que el renderer pinta
  como sparkline de texto decorativa en la columna de tendencia — sin llamadas de red
  extra. Contrato completo en [`docs/architecture/server.md`](docs/architecture/server.md)
  y [`docs/server-internals.md`](docs/server-internals.md).
- **Chunks de panel lazy (issues #920 → #981)**: los paneles pesados no se embeben en
  la entrada inline: se sirven on-demand como `/panels/<name>.js` (allow-list
  `PANEL_CHUNK_NAMES` en `model-router/server/routes/meta.mjs`, ensamblados por
  `model-router/server/panels-lazy.mjs`) y los carga `ensurePanelChunk` al activarse la pestaña.
  El round 3 (#981) sacó el bloque de routers (69.953 bytes) del bundle eager, que
  bajó de 229.879 a 162.203 bytes; el presupuesto de
  `scripts/renderer-bundle.baseline.json` (margen 5%) falla cualquier reintegración
  regresiva. Detalle en [`docs/architecture/renderer.md`](docs/architecture/renderer.md).
- **Panel «Historial» en el canvas (issue #915)**: la pestaña de routers incluye un panel
  «Historial» que lista el registro de cambios duradero de #786/#898 mediante
  `GET /routers/history` (con token, `limit` opcional curado —entero positivo clampado a
  200; un valor inválido responde `400` con `routers-history-bad-limit`—; entradas
  `{ at, event, router }` más recientes primero) y un botón «Restaurar» que ejecuta
  `POST /routers/history/restore`. El restore revuelve el snapshot de deshacer más
  reciente comprobando un `baseRevision` guardado: si otra ventana ya guardó, el
  servidor responde el `412` curado de siempre y el canvas adopta el estado del
  servidor; con la pila vacía responde `400` `no-undo-snapshot`. Cada restore
  confirmado se registra en el log como `router-restore`.
- **Import de routing.json con vista previa (issue #916)**: `POST /routing/import`
  simetriza con el export: el cuerpo (`{ routingText }` o `{ document }`, también
  `dryRun: true/false` + `confirm: true` + `baseRevision` opcional) se valida
  contra el catálogo en vivo antes de tocar disco. El **dry-run es el modo por
  defecto**: responde `200 { dryRun: true, preview, revision }` con un diff campo a
  campo (valores con forma de secreto —claves tipo `token`/`secret`/`password`—
  siempre redacteados a `[redacted]`) y **no persiste nada**. La aplicación exige el
  doble opt-in (`dryRun: false` + `confirm: true`), revalida dentro del lock
  cross-proceso y comparte el contrato `412` de conflicto de revisión con
  `POST /routing`. Un documento malicioso responde `4xx` con `ClientError` curado y
  códigos estables (`routing-import-too-large`, `routing-import-bad-json`,
  `routing-import-invalid`, `routing-import-unknown-fields`); los pines de modelo se
  confirman contra el catálogo (#388) y el gate de seguridad de prompt de
  `activeRouter` se reutiliza de `profiles.mjs` (#879/#892). El presupuesto por ruta
  es de 30/min, consistente con `/failover/export`, y toda respuesta lleva
  `Cache-Control: no-store`. El canvas añade una sección **Importar routing.json**
  con «Vista previa» y «Aplicar» (habilitado solo tras una vista previa válida).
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
  falle (issue #121). Antes de escribir, el botón pide un dry-run a
  `GET /routers/apply-preview` y muestra un modal con el diff por rol (de → a), el
  router activo y los ids sin confirmar; nada se persiste hasta confirmar (issue
  #772). La pestaña guía incluye además un **playground** (`GET
  /routers/playground`, issue #896): escribes un prompt y el canvas te muestra qué
  ruta, modelo y `effort` elegiría el router — un dry-run determinista que no llama
  a ningún proveedor ni escribe nada en disco.
- **Switching `auto` + decisor explícito**: si el router usa `switching: "auto"`, el
  workflow *plan-then-execute* consulta en cada etapa a un modelo barato (el rol
  `execute`) con un prompt de decisión estricta en JSON; la ruta elegida fija el
  modelo y el `effort` de esa etapa. Si el decisor no responde algo parseable, se
  cae al modelo del rol sin interrumpir el workflow. También existe el workflow
  **`router-decide`** (registrado como herramienta) para pedir una decisión puntual
  a un router activo o por nombre, sin ejecutar nada.
- **Cadena de fallback y failover en la UI (issues #858/#852)**: cada tarjeta de
  router muestra su cadena `fallback` configurada y el editor de router la edita con
  el mismo picker de catálogo que usa la pestaña de routing; una cadena vacía
  significa sin failover y `POST /routers/save` revalida los ids contra el catálogo
  antes de persistir (`pins-unconfirmed` si alguno no se confirma). El failover es
  opt-in vía `fallbackOrder`: reintento único ante 5xx/timeout, y el resultado del
  workflow reporta `servedBy`/`fallbackUsed` (más la traza `attempts`); la pestaña
  de routing pinta esa traza («Trail de failover») del último resultado reportado.
  El detalle completo está en [`docs/configuration.md`](docs/configuration.md).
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

## Catálogo de sesión y diagnóstico de modelos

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

Detección de IDs obsoletos (drift) en routers guardados: **opt-in** y fuera del hot
path. `routerDecide` nunca comprueba el catálogo; la detección se invoca de forma
explícita vía `GET /routers/drift` (el endpoint del servidor loopback, `no-store`,
con presupuesto de rate limit propio) o la API `checkRouterDrift()`/
`findRouterDrift()`. El resultado es una lista de routers con los model ids que el
catálogo vivo ya no confirma (id cualificado desconocido o id desnudo ambiguo), y
se cachea 60 s (`ROUTER_DRIFT_TTL_MS`); `?force=1` o `checkRouterDrift({ force: true })`
fuerza una relectura. Con catálogo vacío no se reporta nada (`checked: false`), igual
que el normalizador estricto: un bache de catálogo nunca fabrica falsas
alarmas ni oculta un router.

To add providers, open **Settings → Model providers → Add provider** in the GitHub
Copilot desktop app, save its endpoint and model, then select that model in the app's
model picker. For the standalone CLI, add provider and model entries to
`~/.copilot/providers.json` (or configure `COPILOT_PROVIDERS_CONFIG`) and restart the
CLI. The CLI configuration can contain plaintext credentials; keep it private and do
not commit or copy credentials into this extension. See the [Copilot app
guide](https://docs.github.com/en/copilot/how-tos/github-copilot-app/add-llm-models)
and [Copilot CLI guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models).

> La cascada que resuelve fabricante, precio y notas de benchmark cuando el runtime no los publica está en [`docs/catalog-ui.md`](docs/catalog-ui.md).
> Cómo se construye la instantánea de datos a partir de tres fuentes públicas sin clave (con los contadores oficiales debajo) está documentado en [`docs/model-data.md`](docs/model-data.md).

<!-- model-counts:start -->
Generated by `scripts/check-readme.mjs --write` from `meta.counts`.

Resultado: **279 modelos, 279 con fabricante, 240 con precio, 70 con benchmarks y 57 con velocidad**.
<!-- model-counts:end -->

> La atribución de cada cifra, la base legal de la reutilización, el significado de la tilde `~` y los modelos sin precio público están en [`docs/model-data.md`](docs/model-data.md).
> La fórmula de la recomendación por rol (pesos, normalización contra el ranking público y empates) está en [`docs/catalog-ui.md`](docs/catalog-ui.md).
> La cadencia del workflow `refresh-data.yml` y su política de no hacer push directo a `main` están en [`docs/model-data.md`](docs/model-data.md).
> El manifiesto SHA-256 (`model-router/data/manifest.json`) que fija las instantáneas y descargas de terceros, y su gate en CI, están en [`docs/model-data.md`](docs/model-data.md).
> La barra de filtros por fabricante y estimadas/sin precio de la pestaña **Comparativa** está documentada en [`docs/catalog-ui.md`](docs/catalog-ui.md).
> Los ejes, el color por fabricante, los halos de disponibilidad y los filtros propios de la **pestaña 3D** están en [`docs/catalog-ui.md`](docs/catalog-ui.md).

## Instalación

**Alinea tu runtime con CI (#738).** CI ejecuta los jobs principales sobre Node 22
(matrix 22/24 en `.github/workflows/test.yml`). Antes de tocar código, ejecuta
`nvm use` en la raíz del repo para leer `.nvmrc` y alinear tu versión local; en
Windows usa el equivalente (`fnm`, `volta` o `nvm-windows`). `engines.node` en
`package.json` es advisory (`>=22`): no bloquea Node 26, pero alinear dev y CI
evita drift de runtime como el que enmascaró el bug de #734.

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

Los merges a `main` que modifican `model-router/` publican automáticamente releases
`vX.Y.Z` (workflow `release.yml`): sube la versión de `package.json`, etiqueta el commit
y adjunta un zip con `model-router/`, `install.ps1` y `package.json`. Desde la issue
#636 las releases se agrupan por ventana de merge: máximo una release cada 24 h
(`RELEASE_WINDOW_HOURS`); el primer push posterior a la ventana publica todo lo mergeado
desde la última etiqueta, y los runs manuales (`workflow_dispatch`) publican siempre
de inmediato. Desde la issue #934 el bump sigue versionado semántico dirigido por los
commits mergeados desde la última etiqueta: cualquier commit con subject `feat:` sube el
componente minor (`1.0.194` → `1.1.0`); un `BREAKING CHANGE` en el mensaje o un tipo con
bang (`feat!:`) sube major; el resto (`fix:`, `docs:`, `chore:`, …) sube patch. La
clasificación vive en `scripts/release-version.mjs` (`classifyBump`) y la aplica
`release.yml` con `--commits-from` sobre la última etiqueta `v*`; sin etiqueta legible
degrada a patch. Para instalar esa versión exacta:

```powershell
$tag = "v1.0.1"  # sustitúyelo por la versión que quieras instalar
gh release download $tag --repo svg153/copilot-model-router --pattern "*.zip"
Expand-Archive "model-router-$tag.zip" -DestinationPath release
cd release
./install.ps1
```

`--repo` hace la descarga independiente del directorio de trabajo: funciona
fuera de un clone y nunca resuelve el repo equivocado.

Desde la issue #945 cada release adjunta además `SHA256SUMS.txt` (lo publica
`scripts/publish-checksums.mjs` en el workflow `release.yml`). `install.ps1` expone
el switch `-FromRelease -Version <tag>`: descarga el zip de la release y su fichero
de sumas desde GitHub y verifica el SHA256 de forma fail-closed — mismatch de digest,
sumas ausentes o entrada ausente abortan la instalación sin descomprimir nada.
`-SkipChecksum` evita la verificación pero imprime un aviso explícito.

```powershell
./install.ps1 -FromRelease -Version v1.0.194
```

El histórico de versiones está en [CHANGELOG.md](CHANGELOG.md): `release.yml`
añade automáticamente la sección de cada release nuevo con un commit a `main` marcado
`[skip ci]` (para no re-disparar los workflows de CI). `CHANGELOG.md` conserva solo las
5 últimas versiones; las anteriores están en [CHANGELOG-history.md](CHANGELOG-history.md).

*EN:* The version history lives in [`CHANGELOG.md`](CHANGELOG.md), kept in sync
automatically: after every release, `release.yml` prepends the new section and commits
it to `main` with a `[skip ci]` message so CI is not retriggered. `CHANGELOG.md` keeps
only the 5 newest releases; older ones are in [`CHANGELOG-history.md`](CHANGELOG-history.md).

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
Pruebas, lint, ficheros dorados y las tandas end-to-end se ejecutan en cada PR; están listados en [`docs/testing.md`](docs/testing.md), [`docs/ci.md`](docs/ci.md) y [`docs/e2e.md`](docs/e2e.md), y el flujo completo de golden files vive en [`docs/golden-files.md`](docs/golden-files.md).

### Comandos

Todos los comandos existen en `package.json`; tabla mantenida en sincronía con los
scripts reales (issue #589):

| Comando | Qué hace |
| --- | --- |
| `npm run lint` | Análisis estático con ESLint sobre todo el repo (`--max-warnings 0`). |
| `npm run typecheck` | Verificación de tipos con `tsc --noEmit`, sin emitir ficheros. |
| `npm test` | Suite de pruebas unitarias de `model-router/test/`. |
| `npm run test:isolated` | Mismas pruebas, pero cada fichero en un proceso aislado. |
| `npm run test:coverage` | Suite completa con cobertura experimental de Node. |
| `npm run test:coverage:check` | Gate de regresión de cobertura: falla si la cobertura de líneas/ramas/funciones baja de los mínimos documentados en `docs/ci.md` (issue #374). |
| `npm run smoke` | Smoke de sintaxis: `node --check` sobre todos los `.mjs` del repo. |
| `npm run e2e` | End-to-end real: arranca el servidor loopback y ejercita los flujos. |
| `npm run e2e:renderer` | Flujos del renderer (mitad cliente) contra el servidor real. |
| `npm run e2e:errors` | E2E de rutas de error: `scripts/e2e-errors.mjs` ejercita los escenarios de error saneados (issue #668). |
| `npm run e2e:bulk` | Ciclo de vida bulk en un paso: `scripts/e2e-bulk.mjs` ejecuta los flujos bulk (export/import round-trip + lifecycle HTTP completo, issue #802). |
| `npm run e2e:all` | Suite e2e completa en un paso: `smoke` + `e2e` + `e2e:errors` + `e2e:renderer`, con fallo rápido. |
| `npm run audit` | Auditoría de dependencias (`npm audit --audit-level=high`). |
| `npm run audit:retry` | Reintenta `npm run audit` hasta 3 veces con back-off, como en CI; un informe real de vulnerabilidades falla sin reintentar. |
| `npm run goldens:check` | Comprueba los pines dorados del renderer en modo comprobación. |
| `npm run goldens:guard` | Guard byte-exacto (issue #922): regenera los goldens en un dir temporal y los compara byte a byte con los commiteados; nunca escribe en el repo. |
| `npm run goldens:update` | Actualiza los ficheros dorados en modo escritura; exige confirmación explícita con `--yes` o `UPDATE_GOLDENS=1` (issue #261). |
| `npm run regen-golden` | Regenera los ficheros dorados bajo supervisión. |
| `npm run profile:startup:gate` | Mide el coste de arranque del servidor y aplica el gate de rendimiento. |
| `npm run check:readme` | Valida las cifras del README contra `meta.counts`. |
| `npm run check:readme:i18n` | Valida la paridad ES/EN de los README (bloque generado y secciones). |
| `npm run check:prepush` | Gate rápido y 100% offline (lint + comandos de docs + checks del README); se ejecuta tras el hook pre-push opt-in, nunca la suite completa (issue #788). |
| `npm run hooks` | Instalador opt-in de los git hooks (`core.hooksPath=.githooks`); nada se instala automáticamente (issue #788). |
| `npm run check:release` | Comprueba la integridad de los releases. |
| `npm run check:docs:commands` | Gate de docs: prosa obsoleta de tests y paridad de las tablas de comandos con `package.json` (issues #768/#818). |
| `npm run docs:parity` | Gate de paridad ES/EN de los docs temáticos: todo encabezado de nivel 1-2 de los docs bilingües debe llevar ambos idiomas (issue #939). |
| `npm run check:arch-sync` | Verifica que los docs de arquitectura sigan sincronizados con el código (issues #691/#708). |
| `npm run validate:workflows` | Valida el YAML estricto de los workflows de GitHub Actions (issue #660). |
| `npm run bench:server` | Benchmark del servidor loopback (`scripts/bench-server.mjs`). |
| `npm run bench:renderer` | Benchmark de los flujos del renderer (`scripts/bench-renderer.mjs`). |
| `npm run bench:startup` | Benchmark del arranque en frío del servidor (process spawn → primer 200 en `/data`, `scripts/startup-bench.mjs`, issue #840) más los presupuestos de latencia de la ruta de petición —routing-resolution con presupuesto absoluto de p95 y round-trip save+apply con banda relativa asimétrica por plataforma (deterioro ±15% estricto, mejora solo bajo ancla×0.4) — (issue #880). |

Si algún comando falla de forma recurrente (reintentos de `npm audit` en CI, fallos del
gate de performance de arranque o conflictos de lock 412), el runbook es el manual
[`docs/troubleshooting.md`](docs/troubleshooting.md).

> **Al clonar el repo**: los hooks de desarrollo (`pre-push` y `commit-msg`) no se
> activan solos. Ejecuta `npm run hooks` y verifica con
> `git config core.hooksPath` (debe imprimir `.githooks`). Detalle en
> [CONTRIBUTING.md](CONTRIBUTING.md) → «Activación de hooks» (issue #944).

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

### Router corrupto: modo seguro y recuperación

Si `routing.json` está dañado (JSON truncado o inválido) o no se puede leer, el
servidor **no falla**: arranca en *modo seguro*.

- **Detección**: al leer `routing.json` en el arranque (o en la primera lectura),
  un JSON que no parsea dispara un aviso una vez por proceso en el log local de la
  extensión: `[model-router] routing.json está dañado; modo seguro: …`. El canvas
  nunca recibe el detalle interno.
- **Comportamiento en modo seguro**: si existe `artifacts/routing.json.bak` y parsea,
  se restaura esa última copia válida; si no, se usan los valores por defecto. El
  archivo corrupto **no se modifica** en la ruta de lectura.
- **Sin pérdida silenciosa**: cualquier escritura posterior (`POST /routing`,
  `/reset`, `/routers/import`, `undo`) cuarentena los bytes corruptos en
  `artifacts/routing.json.corrupt` **antes** de sobrescribirlos, y un `undo` nunca
  copia un archivo corrupto dentro del `.bak`. Si la cuarentena fallara, el guardado
  aborta en vez de destruir los bytes.
- **Recuperación manual**: inspecciona `routing.json.corrupt` y restaura tu
  configuración copiando `routing.json.bak` sobre `routing.json` (o corrigiendo el
  JSON a mano), o usa *Restaurar por defecto* desde el panel. El gate de regresión
  de este flujo es `model-router/test/routing-corrupt-startup.test.mjs`.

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

El guardado de configuración (`POST /save`, issue #388) valida además cada pin de
modelo — el `model` y el `fallback[]` de cada rol y de cada subagente — contra el
catálogo vivo antes de persistirlo: un pin que el catálogo no confirma se rechaza con
`400` y un `ClientError` legible (p. ej. `roles.execute.model → «id-desconocido»`), en
vez de persistirlo en silencio y que el runtime rutee después a otro modelo. Un
catálogo vacío no confirma nada (guardado no-op), un id con prefijo de proveedor se
acepta siempre y un id pelón ambiguo es inválido.

Perfiles exportables (`GET /routers/export`, `POST /routers/import`, issue #642):
`GET /routers/export` devuelve un JSON portable con toda la configuración (`routing`
más `routers`), saneado de secretos: cualquier clave que parezca un secreto
(`token`, `secret`, `password`, `api_key`, `authorization`, `credential`…) se omite
recursivamente antes de escribir el fichero. `POST /routers/import` recibe ese
mismo formato (`{ format: "copilot-model-router-profile", version, exportedAt,
routing, routers }`), valida el esquema completo, comprueba cada pin de modelo
contra el catálogo vivo (mismas reglas que `POST /save`), rechaza datos malformados
con un `ClientError` legible y, si la revisión de routing cambió desde la exportación
(`baseRevision`), responde `412` en vez de pisar el estado local. La importación
reemplaza la configuración entera en un solo paso y queda revertible con un único
**Deshacer**. El canvas añade los botones **Exportar** y **Importar** (con modal de
confirmación) junto a **Deshacer**. Antes de confirmar, el modal de importación
pinta un **preview diff** (issue #747): por cada router indica si se **creará**
(`＋`), se **actualizará** (`～`, con el detalle de campos y pins que cambian:
nombre, descripción, modo, prioridad y por ruta los pines/effort/guidance) o se
**conserva** sin cambios (`·`) — el servidor nunca borra routers ausentes del
perfil, así que el preview jamás promete borrados. Nada se escribe hasta pulsar
**Importar y reemplazar**; el render usa solo DOM seguro (`textContent`, nunca
`innerHTML`).

Export/import por router individual (`GET /routers/export-router`, `POST
/routers/import-router`, issue #736): `GET /routers/export-router?name=<router>`
devuelve `{ format: "copilot-model-router-router-profile", version: 1, exportedAt,
router }` construido con whitelists estrictos de campos (nivel superior, documento
del router y cada ruta), así solo salen de la máquina claves documentadas — nunca
nada parecido a un secreto. `POST /routers/import-router` valida el perfil en un
orden fijo (shape → `format` → `version` (nunca se eco) → campos desconocidos →
claves del documento y de las rutas → pines contra el catálogo vivo), responde `400`
con un `ClientError` curado ante cualquier dato malformado y escribe el router vía
`saveRouter`: honra `baseRevision` con `412` en conflicto y queda revertible por la
pila de **Deshacer** de routers. El canvas añade un botón **Exportar** por tarjeta de
router y reconoce este formato al importar. Su modal de confirmación también
ensena el preview diff de #747 (crear/actualizar/conservar con el detalle de
campos que cambian) antes de escribir nada.

Exportación/importación en lote con selección (`GET /routers/export-bulk`, `POST
/routers/import-bulk`, issue #750): cada tarjeta de router lleva un checkbox
«incluir en el export en lote» y una barra de acciones añade **Seleccionar todos**,
**Exportar selección** e **Importar lote…**. `GET
/routers/export-bulk?name=<router>&name=<router>` devuelve `{ format:
"copilot-model-router-bulk-router-profile", version: 1, exportedAt, routers: [...] }`
con la misma whitelist estricta y saneado de secretos que el export individual; una
selección vacía responde `400` (`bulk-router-profile-missing-routers`) y un nombre
desconocido `400` (`router-not-found`), nunca `500`. `POST /routers/import-bulk`
valida el sobre (`bulk-router-profile-invalid`, `bulk-router-profile-bad-format`,
`bulk-router-profile-bad-version` sin eco del valor recibido,
`bulk-router-profile-unknown-fields`, `bulk-router-profile-missing-routers`) y
**cada ítem antes de escribir nada** (all-or-nothing en validación): si algún router
falla, responde `400` (`bulk-router-profile-invalid-items`) con un array `items` por
posición (`index`, `name` seguro o `null`, `ok`, código de máquina y texto curado —
nunca payloads crudos del usuario). El perfil incluye además el campo `priority` de
cada router (issue #763), de modo que el round-trip export→import preserva el orden
explícito de la lista; el import lo valida igual que routing-core (entero seguro
>= 0). Solo si todo valida, los routers se escriben
secuencialmente vía `saveRouter` (un snapshot de **Deshacer** cada uno);
`baseRevision` se honra en la primera escritura, así que una base obsoleta sigue
respondiendo `412`. Si una escritura intermedia falla, el lote se revierte por
completo (issue #760, mismo patrón snapshot/rollback que `POST /routers/import`):
los routers ya escritos vuelven a su estado previo, se descartan los niveles de
**Deshacer** que empujó esa ejecución y el fallo responde un `400` curado
(`bulk-router-profile-write-failed`), nunca `500`. `routing.json` no se toca.
Desde la issue #764 el import lleva límites anti-DoS: antes de validar o escribir
nada, un perfil con más routers que `ROUTER_BULK_IMPORT_MAX_ITEMS` (200 por
defecto) o un payload mayor que `ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES` (2 MiB por
defecto, en bytes UTF-8 del perfil recibido) responde `400`
(`bulk-router-profile-too-many-items` / `bulk-router-profile-payload-too-large`),
sin eco del payload rechazado y sin escribir ningún router. El cap de 2 MiB solo
vincula de facto las invocaciones directas del módulo: por HTTP `readBody`
rechaza primero los cuerpos por encima de `MAX_BODY_BYTES` (256 KiB), y la
invariante «cap bulk >= MAX_BODY_BYTES» la fija `model-router/test/bulk-cap-coherence.test.mjs`
(issue #791). Su
modal de confirmación también enseña el **preview diff** de #747 por ítem (issue
#765: crear/actualizar/conservar con el detalle de campos y pins que cambian)
antes de escribir nada; el render usa solo DOM seguro (`textContent`, nunca
`innerHTML`).

Preview antes de aplicar un router (`GET /routers/apply-preview`, issue #772):
pulsar *Aplicar router* ya no escribe directamente — el canvas pide primero un
dry-run al servidor y enseña un modal de diff antes de confirmar (mismo patrón
que el preview de import de #747). El endpoint compone en memoria el mismo
pipeline que ejecutaría `saveRouting` (`applyRouterPatch` →
`assertValidModelPins` → `mergeRouting` → `normalizeRoutingModels`) y responde
`{ preview, name, before, routing, diff, unresolved, matched }`: el routing
resultante y el diff por rol más el router activo. Sin `name` previsualiza el
primer router del registro; un nombre inexistente responde `404`
(`router-not-found`) — a diferencia del `400` del POST, aquí es una lectura — y
un registro vacío `400` (`no-routers-to-apply`). El preview no toma lock, no
escribe snapshot ni backup, lee el catálogo con `refresh: false` y deja
`routing.json` intacto; el aviso de cambios sin guardar (#119) vive ahora dentro
de este mismo modal.

Playground de decisión de router (`GET /routers/playground`, issue #896): la
pestaña guía tiene un sub-tab *Playground* donde escribes un prompt y el canvas
pregunta al servidor qué decisión tomaría un router sin ejecutar nada. La lógica
pura (`simulateRouteDecision` en `model-router/routing/playground.mjs`) tokeniza
el prompt, puntúa cada ruta por keywords contra su `name`/`when`/`guidance` y
reutiliza el mismo `parseRouteDecision` del decidor real para responder
`{ router, route, model, effort, reason }`. Es determinista (mismo prompt →
misma decisión), nunca llama a `fetchCatalog` ni a ningún proveedor, no toma lock
y deja `routing.json` intacto. Sin `router` usa el snapshot `activeRouter` o el
único router guardado; un prompt vacío responde `400` (`playground-empty-prompt`)
y uno con contenido inseguro —caracteres de control o delimitadores de política—
`400` (`playground-prompt-unsafe`).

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

EN: Exportable profiles (`GET /routers/export`, `POST /routers/import`, issue #642):
`GET /routers/export` returns a portable JSON with the whole configuration (`routing`
plus `routers`), sanitized of secrets: any key that looks like a secret (`token`,
`secret`, `password`, `api_key`, `authorization`, `credential`…) is recursively
stripped before the file is written. `POST /routers/import` accepts that same format
(`{ format: "copilot-model-router-profile", version, exportedAt, routing, routers }`),
validates the full schema, checks every model pin against the live catalog (same rules
as `POST /save`), rejects malformed data with a readable `ClientError` and, when the
routing revision changed since the export (`baseRevision`), replies `412` instead of
overwriting local state. Import replaces the whole configuration in a single step and
is revertible with one **Undo**. The canvas adds **Export** and **Import** buttons
(with a confirmation modal) next to **Undo**. Before confirming, the import modal
renders a **preview diff** (issue #747): per router it shows whether it will be
**created** (`＋`), **updated** (`～`, listing the fields and pins that change:
name, description, switching mode, priority and, per route, pins/effort/guidance)
or **kept** unchanged (`·`) — the server never deletes routers missing from the
profile, so the preview never promises deletions. Nothing is written until
**Import and replace** is clicked; the render uses safe DOM only (`textContent`,
never `innerHTML`).

EN: Per-router export/import (`GET /routers/export-router`, `POST
/routers/import-router`, issue #736): `GET /routers/export-router?name=<router>`
returns `{ format: "copilot-model-router-router-profile", version: 1, exportedAt,
router }` built from strict field whitelists (top level, router document and each
route), so only documented keys — and never anything secret-like — can leave the
machine. `POST /routers/import-router` validates the profile in a fixed order
(shape → `format` → `version` (never echoed back) → unknown fields → router
document and route keys → model pins against the live catalog), replies `400` with
a curated `ClientError` on anything malformed and writes the router via
`saveRouter`: it honors `baseRevision` with `412` on conflict and is revertible
through the usual routers **Undo** stack. The canvas adds an **Export** button on
every router card and recognizes this format on import. Its confirmation modal
also shows the #747 preview diff (create/update/keep with the field-level changes)
before anything is written.

EN: Bulk export/import with selection (`GET /routers/export-bulk`, `POST
/routers/import-bulk`, issue #750): every router card carries an "include in bulk
export" checkbox and an action bar adds **Select all**, **Export selection** and
**Import bulk…**. `GET /routers/export-bulk?name=<router>&name=<router>` returns
`{ format: "copilot-model-router-bulk-router-profile", version: 1, exportedAt,
routers: [...] }` with the same strict whitelist and secret sanitizing as the
single-router export; an empty selection replies `400`
(`bulk-router-profile-missing-routers`) and an unknown name `400`
(`router-not-found`) — never `500`. `POST /routers/import-bulk` validates the
envelope (`bulk-router-profile-invalid`, `bulk-router-profile-bad-format`,
`bulk-router-profile-bad-version` without echoing the received value,
`bulk-router-profile-unknown-fields`, `bulk-router-profile-missing-routers`) and
**every item before writing anything** (all-or-nothing on validation): if any
router fails, it replies `400` (`bulk-router-profile-invalid-items`) with a
per-position `items` array (`index`, safe `name` or `null`, `ok`, machine code and
curated text — never raw user payloads). The profile also carries each router's
`priority` field (issue #763), so the export→import round-trip preserves the
explicit list order; import validates it exactly like routing-core (safe integer
>= 0). Only when everything validates are the
routers written sequentially via `saveRouter` (one **Undo** snapshot each);
`baseRevision` is honored on the first write, so a stale base still replies `412`.
If an intermediate write fails, the whole batch rolls back (issue #760, the same
snapshot/rollback pattern as `POST /routers/import`): routers already written are
restored to their previous state, the **Undo** levels this run pushed are dropped,
and the failure replies a curated `400` (`bulk-router-profile-write-failed`), never
`500`. `routing.json` is untouched. Since issue #764 the import carries DoS caps:
before validating or writing anything, a profile with more routers than
`ROUTER_BULK_IMPORT_MAX_ITEMS` (200 by default) or a payload larger than
`ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES` (2 MiB by default, UTF-8 bytes of the
received profile) replies `400` (`bulk-router-profile-too-many-items` /
`bulk-router-profile-payload-too-large`), without echoing the rejected payload and
without writing any router. The 2 MiB cap effectively binds only direct module
invocations: over HTTP `readBody` rejects bodies above `MAX_BODY_BYTES` (256 KiB)
first, and the invariant "bulk cap >= MAX_BODY_BYTES" is locked by
`model-router/test/bulk-cap-coherence.test.mjs` (issue #791). Its confirmation modal also renders the #747
**preview diff** per item (issue #765: create/update/keep with the field-level and
pin changes) before anything is written; the render uses only safe DOM
(`textContent`, never `innerHTML`).

EN: Preview before applying a router (`GET /routers/apply-preview`, issue #772):
clicking *Apply router* no longer writes directly — the canvas first asks the
server for a dry run and shows a diff modal before confirming (same pattern as
the #747 import preview). The endpoint composes in memory the same pipeline
`saveRouting` would run (`applyRouterPatch` → `assertValidModelPins` →
`mergeRouting` → `normalizeRoutingModels`) and replies `{ preview, name, before,
routing, diff, unresolved, matched }`: the resulting routing plus the per-role
and active-router diff. Without `name` it previews the first router of the
registry; an unknown name replies `404` (`router-not-found`) — unlike the POST's
`400`, this one is a read — and an empty registry replies `400`
(`no-routers-to-apply`). The preview takes no lock, writes no snapshot or
backup, reads the catalog with `refresh: false` and leaves `routing.json`
untouched; the unsaved-changes warning (#119) now lives inside this same modal.

EN: Router-decision playground (`GET /routers/playground`, issue #896): the
guide tab has a *Playground* sub-tab where you type a prompt and the canvas asks
the server which decision a router would make without executing anything. The
pure logic (`simulateRouteDecision` in `model-router/routing/playground.mjs`)
tokenizes the prompt, scores each route by keywords against its
`name`/`when`/`guidance` and reuses the real decider's `parseRouteDecision` to
reply `{ router, route, model, effort, reason }`. It is deterministic (same
prompt → same decision), never calls `fetchCatalog` or any provider, takes no
lock and leaves `routing.json` untouched. Without `router` it uses the
`activeRouter` snapshot or the single saved router; an empty prompt replies
`400` (`playground-empty-prompt`) and one carrying unsafe content — control
characters or policy delimiters — `400` (`playground-prompt-unsafe`).

EN: Renaming an existing router (`POST /routers/save` with `originalName`, issue
#146) removes the previous file instead of leaving it orphaned: both names are
validated with the same regex as any save before any `join`/`unlink`, and undoing
the rename restores the old name and deletes the new one in the same step. The
server leaves a `.last-rename` sidecar (no `.json` extension, so invisible to the
listing) in `routers.bak/`; a later snapshot clears it, so it can never delete a
file it did not create.

EN: Reordering router priority (issue #746): the **▲ Move up** / **▼ Move down**
buttons on each router card change the list order and persist it — every router
carries an optional `priority` field (integer ≥ 0) and `GET /routers` sorts by it,
with routers lacking `priority` keeping the filename order afterwards. The reorder
reuses the existing `POST /routers/save` flow with the chained `baseRevision` (412
conflicts as always), so only routers whose order changed are rewritten and every
step lands in the undo stack. Editing a router preserves its `priority`.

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

> Cómo fijar modelos de forma persistente sin abrir el panel (el comando `copilot config` no puede escribir esos ajustes) está en [`docs/configuration.md`](docs/configuration.md).
> El perfil de enrutado de `Auto` y cómo se comprueba está en [`docs/configuration.md`](docs/configuration.md).
> La detección de modelos BYOK por forma de id y las etiquetas visibles del grupo (`providerLabels`) están en [`docs/configuration.md`](docs/configuration.md).
> Las cadenas `fallback` por rol y subagente (proyectadas como permiso en `policyProse`, no como reintento automático) están en [`docs/configuration.md`](docs/configuration.md).
> El failover automático de routers (`fallbackOrder`, opt-in: reintento único ante 5xx/timeout con `servedBy` trazable, issues #838/#852; edición de la cadena en la UI del editor de router desde #858 y traza `servedBy`/`fallbackUsed`/`attempts` visible en la pestaña de routing desde #877) está en [`docs/configuration.md`](docs/configuration.md).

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
- **Alcance del 412 de concurrencia optimista (issue #182; locks cross-process para
  `routing.json` desde #523/#534 y para `routers/` desde #823)**: `routing.json` y `routers/` se protegen contra
  escrituras concurrentes con mecanismos distintos. **`routing.json`**: cada ventana del
  canvas arranca su propio servidor loopback sobre el mismo directorio de artefactos, de
  modo que serializar solo dentro del proceso no basta; desde #523/#534 la ventana
  completa leer-comprobar-revisión-escribir de los handlers HTTP se ejecuta dentro de
  `withRoutingLock` (`model-router/persistence/routing-lock.mjs`), un lock file
  cross-process atómico (creación exclusiva `open(..., "wx")`) junto a `routing.json`,
  con sonda de PID vivo, TTL anti-lock-obsoleto y liberación garantizada en `finally`
  (el `release()` solo borra el lock cuyo PID registrado es el propio proceso, fix
  TOCTOU de #547).
  El 412 es por tanto **fiable cross-process**: si otro proceso guardó antes, la
  revisión en disco ya no coincide y el conflicto se detecta de forma determinista (el
  mensaje se endureció en #537, ya sin la advertencia de «mejor esfuerzo»).
  **`routers/`**: desde #823 las mutaciones se serializan en dos capas dentro de
  `withRoutersLock` (`model-router/persistence/routers-lock.mjs`): el mutex de
  promesas intra-proceso (#167) y, encima, el mismo lock file cross-process que
  `routing.json` (`${ROUTERS_DIR}.lock`, creación exclusiva `open(..., "wx")` con
  sonda de PID vivo, TTL anti-lock-obsoleto y liberación garantizada en `finally`),
  con fallback graceful al mutex si el lock no puede crearse (p. ej. permisos): se
  avisa una vez y la serialización intra-proceso continúa. El 412 es por tanto
  **fiable entre procesos**: dos procesos con la misma `baseRevision` nunca se
  pisan — exactamente una escritura gana, el perdedor espera el lock, revalida la
  revisión en el punto de commit y recibe 412 (cierra el race documentado en #182;
  hay un test de dos procesos reales con spawn en
  `model-router/test/routers-xlock.test.mjs`). El lock se recupera solo si el PID
  registrado murió o expiró el TTL, así que un crash no deja `routers/` bloqueado;
  `reconcileRouters()` sigue siendo best-effort entre procesos para los journals de
  renombrado que otro proceso dejó a mitad de operación.
  EN: scope of the optimistic-concurrency 412 (issue #182; cross-process lock for
  `routing.json` since #523/#534). `routing.json` and `routers/` are protected against
  concurrent writes with different mechanisms. **`routing.json`**: every canvas window
  boots its own loopback server over the same artifacts directory, so serialising only
  within one process is not enough; since #523/#534 the full read-check-write window of
  the HTTP handlers runs inside `withRoutingLock`
  (`model-router/persistence/routing-lock.mjs`), an atomic cross-process lock file
  (exclusive-create `open(..., "wx")`) next to `routing.json`, with a live-PID probe, a
  stale-lock TTL and guaranteed release in a `finally` block (`release()` only unlinks a
  lock whose recorded PID is this process's — TOCTOU fix in #547). The 412 is therefore
  **reliable cross-process**: if another process saved first, the on-disk revision no
  longer matches and the conflict is detected deterministically (the message was
  hardened in #537, without the old "best-effort" caveat).   **`routers/`**: since #823 mutations serialise in two layers inside
  `withRoutersLock` (`model-router/persistence/routers-lock.mjs`): the in-process
  promise mutex (#167) and, on top of it, the same cross-process lock file as
  `routing.json` (`${ROUTERS_DIR}.lock`, exclusive-create `open(..., "wx")` with a
  live-PID probe, a stale-lock TTL and guaranteed release in a `finally` block),
  with a graceful fallback to the mutex when the lock cannot be created (e.g.
  permissions): a single warning is logged and the in-process serialisation
  continues. The 412 is therefore **reliable across processes**: two processes with
  the same `baseRevision` can never clobber — exactly one write lands, the loser
  waits for the lock, re-checks the revision at the commit point and gets 412
  (closing the race documented in #182; a real two-process spawn test lives in
  `model-router/test/routers-xlock.test.mjs`). The lock self-recovers when the
  recorded PID died or the TTL expired, so a crash never leaves `routers/` stuck;
  `reconcileRouters()` remains best-effort across processes for rename journals a
  different process left mid-operation.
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
- **Autenticación del stream SSE (issue #197, transporte movido a header en #467)**:
  `/events` exige el token por instancia en el header `Authorization: Bearer ...`
  (antes viajaba como query param `?token=...` porque `EventSource` no puede enviar
  headers custom; desde #467 el cliente lee el stream con `fetch()` y ya puede
  mandar el header) y lo valida con la misma comparación *timing-safe* que usa el
  header `X-Router-Token` de los POST. La comprobación es lo primero del handler,
  **antes** de contabilizar conexiones: una petición sin header, con esquema no-Bearer
  o con token vacío o equivocado recibe un **403** limpio (con `no-store`, sin CORS,
  no es `text/event-stream` y su cuerpo no devuelve el valor recibido) y **no consume
  ninguna de las 4 plazas**. Antes de #197 cualquier proceso loopback podía abrir 4
  streams inactivos y dejar el canvas con un 503 permanente, agravado por el *backoff*
  de ~60 s introducido en #177. El renderer (`client-sse.mjs`) abre el stream con
  `fetch()` contra `/events` a secas (`sseUrl()` ya no compone el token en la URL) y
  conserva el header `Authorization` también en las reconexiones con *backoff*. El
  token nunca se registra: el formateador de logs del servidor
  (`formatErrorForLog` → `redactToken`) sustituye `?token=...` y `&token=...` por
  `token=<redacted>` en nombre, mensaje y stack (la redacción se mantiene para logs
  viejos y sondas heredadas), de modo que una URL con credenciales citada por un
  error no acaba en el log local.
  EN: SSE stream authentication (issue #197; token transport moved to a header in
  #467). `/events` requires the per-instance token in the `Authorization: Bearer ...`
  header (it used to ride as a `?token=...` query param because `EventSource` cannot
  send custom headers; since #467 the client reads the stream with `fetch()` and can
  send the header) and validates it with the same constant-time comparison used for
  the `X-Router-Token` header on POSTs. The check is the first thing in the handler,
  **before** any slot accounting: a request with no header, a non-Bearer scheme, an
  empty one, or a wrong one gets a clean **403** (no-store, no CORS, not a
  `text/event-stream`, and its body never echoes what was sent) and **does not
  consume any of the 4 slots**. Before #197 any loopback process could park 4 idle
  streams and leave the canvas on a permanent 503, made worse by the ~60 s *backoff*
  introduced in #177. The renderer (`client-sse.mjs`) opens the stream with
  `fetch()` against plain `/events` (`sseUrl()` no longer builds the token into the
  URL) and keeps the `Authorization` header on *backoff* reconnects too. The token is
  never logged: the server log formatter (`formatErrorForLog` → `redactToken`)
  replaces `?token=...` and `&token=...` with `token=<redacted>` in the name,
  message and stack (the redaction stays for old logs and legacy probes), so a
  credentialed URL quoted by an error cannot end up in the machine-local log.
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
  vive en el cliente (`client-sse.mjs`): reintento exponencial (1 s, 2 s, 4 s…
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
  (`client-sse.mjs`): exponential retries (1s, 2s, 4s… capped at ~60s) that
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
  con su stream vivo asociado (hoy, tras #467, un `fetch` abierto en vez de
  `EventSource`). `connectEvents` ahora registra handlers de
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
- **Contrato de errores sanado (issues #108/#116/#120/#688)**: al canvas solo llegan los
  mensajes del conjunto cerrado `ClientError` (validación → 400; conflicto de
  revisión → 412 con `conflict: true` y el estado actual). Un fallo inesperado en el
  propio guardado responde un **500 genérico** —«Internal server error; check the
  extension log.» con `code: "internal-error"`— y el detalle va **solo** al log de la
  extensión (`logError`), nunca al JSON del canvas: no se filtran rutas absolutas,
  códigos errno ni configuración interna. Desde el issue #688 todo error con `code`
  viaja con **texto neutro en el cable** y el canvas lo traduce a ES/EN
  (`errorCodeDetail`). Desde el issue #745 **todo** error que responde el servidor
  (también los 403 del guardián de `Host`/token y los 404 de rutas desconocidas o
  vendor) lleva un `code` estable y legible por máquina — p. ej. `not-found`,
  `unexpected-host`, `invalid-router-token`, `vendor-not-bundled`, además de los
  ya documentados de perfiles/importación — para que el renderer localice el texto
  sin parses de mensajes. Ese log queda **recortado por defecto** a
  `nombre: mensaje` con las rutas absolutas saneadas (issue #144); define
  `MODEL_ROUTER_DEBUG_STACK=1` para restaurar el stack completo en el log local
  (opt-in explícito, solo para diagnóstico).
  Excepción deliberada (issue #120): si `routing.json` ya quedó escrito y falla un
  paso *post-persistencia* (empuje de ajustes a la sesión viva o difusión SSE), el
  guardado es real, así que el servidor **no** responde 500: devuelve **200 con la
  revisión nueva** y un `degradedWarning` bilingüe (un código estable más un texto ES
  de respaldo que el canvas traduce al idioma de la UI), y registra el fallo en los
  **diagnósticos de enrutado**.
- **Rate limit de ventana deslizante (issue #751)**: todos los POST protegidos
  por token llevan un límite en memoria de **300 peticiones por minuto por
  token** (o por IP del cliente si no trae token). Al superarlo el servidor
  responde **429** con cabecera `Retry-After` (segundos hasta que expira la
  petición más antigua de la ventana); la ventana se reinicia sola a los 60 s.
  El presupuesto se ajusta con la variable de entorno `ROUTER_RATE_LIMIT_PER_MIN`
  (valor entero positivo; los valores no válidos vuelven al valor por defecto).
  Solo en memoria, sin dependencias nuevas y sin registrar nunca el token.
- **Rate limiter por ruta (issue #801)**: los GET sin token de la superficie HTTP
  (`/`, `/routing`, `/defaults`, `/routers`, `/routers/metrics`, `/catalog`,
  `/data` y los exports/`/failover/export`/`/routers/apply-preview`/`/routers/playground`) llevan
  presupuestos independientes por ruta (120/min en lecturas de estado, 60/min en
  catálogo y datos, 30/min en exports, preview y playground), con la misma
  ventana deslizante de 60 s.
  Al superar el presupuesto de una ruta el servidor responde **429** con
  `Retry-After`, `RateLimit-Limit` y `RateLimit-Remaining`; agotar una ruta nunca
  estrangula a otra (buckets aislados por ruta y por cliente). El SSE `/events`
  (propia capsula de plazas), los estáticos `/vendor/*` y las 404 quedan fuera
  del gate, y los POST siguen bajo el presupuesto de token/IP de #751. Solo en
  memoria, sin dependencias nuevas.

EN: Sanitized error contract (issues #108/#116/#120/#688). Only curated `ClientError`
messages reach the canvas — validation failures as 400, revision conflicts as 412
with `conflict: true` plus the current state. An unexpected failure during the save
itself replies with a generic 500 ("Internal server error; check the extension log."
carrying `code: "internal-error"`) while the detail goes **only** to the machine-local extension log via
`logError`, never into the canvas JSON: absolute paths, errno codes and internal
configuration never leak. Since issue #688 every code-tagged error ships **neutral
wire text** and the canvas localizes it (ES/EN) via `errorCodeDetail`. Since issue
#745 **every** error the server answers (including the `Host`/token guard 403s and
the unknown-route and vendor 404s) carries a stable machine-readable `code` — e.g.
`not-found`, `unexpected-host`, `invalid-router-token`, `vendor-not-bundled`, on top
of the already-documented profile/import codes — so the renderer localizes text
without parsing messages. That log is **truncated by default** to `Name: message`
with absolute paths scrubbed (issue #144); set `MODEL_ROUTER_DEBUG_STACK=1` to
restore the full stack in the local log (explicit opt-in, diagnostics only). Deliberate exception (issue
#120): once `routing.json` is on disk, a failure in a *post-persist* step (pushing
settings to the live session, or the SSE broadcast) is a real write, so the server does
NOT answer 500 — it returns **200 with the fresh revision** plus a bilingual
`degradedWarning` (a stable code and a Spanish fallback the canvas renders in the UI
language), and records the failure in the routing diagnostics. Test command note: run
the suite with `npm test` (via `scripts/run-tests.mjs`, which injects `NODE_ENV=test`).
Sliding-window rate limit (issue #751): every token-guarded POST carries an
in-memory budget of **300 requests per minute per token** (or per client IP when
no token is supplied). Exceeding it answers **429** with a `Retry-After` header
(seconds until the oldest request in the window expires); the window resets by
itself after 60 s. Tune the budget with the `ROUTER_RATE_LIMIT_PER_MIN` env var
(positive integer; invalid values fall back to the default). Memory-only, no new
dependencies, and the token is never written to any log. Per-route rate limiter
(issue #801): the token-free GET surface (`/`, `/routing`, `/defaults`,
`/routers`, `/routers/metrics`, `/catalog`, `/data` and the
exports/`/routers/apply-preview`/`/routers/playground`) carries independent
per-route budgets (120/min on state reads, 60/min on catalog and data, 30/min
on exports, preview and playground), on the same 60 s sliding window. Exceeding one route's budget answers **429** with
`Retry-After`, `RateLimit-Limit` and `RateLimit-Remaining`; exhausting a route
never throttles another (buckets isolated per route and client). The SSE
`/events` stream (own slot cap), the cacheable `/vendor/*` assets and 404s stay
ungated, and POSTs remain under the #751 token/IP budget. Memory-only, no new
dependencies.

ES: además de las pruebas unitarias, `npm run e2e` arranca el **servidor real**
en un puerto efímero `127.0.0.1` con un `COPILOT_HOME` temporal y recorre de
extremo a extremo por HTTP: guardar router, guardar configuración, aplicar router
(fijación de modelos), deshacer, el conflicto 412 de concurrencia optimista, el
`ClientError` 400, el guardián de token (`403` sin `X-Router-Token` y, desde #467,
`403` también en `GET /events` sin el header `Authorization: Bearer` válido,
sin consumir plazas SSE), un
`GET /catalog` saneado y el HTML del canvas (`BOOT.routerToken` más los ocho
módulos `client-*.mjs` incrustados). Imprime `ok N/N` y sale con código distinto
de cero si algo falla; nunca toca tus archivos reales ni registra el token.
La limpieza es de lo mejor posible: cerrar el servidor y borrar el
`COPILOT_HOME` temporal reintentan y avisan, sin fallar; un directorio bloqueado
(`EBUSY` en Windows) ya no puede poner roja una tanda verde.
`npm run smoke` solo comprueba sintaxis: esta suite e2e es el gate funcional.

Desde el round 39, `npm test` carga además el reporter
`scripts/lib/skip-summary-reporter.mjs` (issue #978): al terminar el run imprime un
bloque `SKIPPED TESTS (n)` que lista cada test omitido con su motivo declarado — todo
skip DEBE llevar un motivo textual vía `{ skip: 'reason' }` (convención en
[`docs/testing.md`](docs/testing.md), sección 6). Y la tanda e2e cubre desde #977 el
flujo de conflicto 412/`ClientError` curado y las cadenas multi-undo/redo de varios
pasos (detalle en [`docs/e2e.md`](docs/e2e.md), sección 6).

ES: el análisis estático se lanza con `npm run lint` (`eslint . --max-warnings 0`,
issue #199): un conjunto de reglas de corrección — las recomendadas de JavaScript
sin formato, enumeradas en `eslint.config.mjs` — sobre los `.mjs`/`.js` propios
del repo, dejando fuera `node_modules/`, `model-router/data/`,
`model-router/vendor/`, los `model-router/test/__golden__/` generados y los fixtures del renderer.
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

El wrapper es `scripts/test-renderer-flows.mjs`: monta cada flujo contra el servidor
loopback real y recoge automáticamente todos los `model-router/test/renderer-flows/*.test.mjs`,
así que añadir un flujo nuevo no exige tocar `package.json`.

> La semántica *idle-only* del timeout por petición, el 408 con cuerpo saneado y la exención deliberada de SSE están en [`docs/server-internals.md`](docs/server-internals.md).
> Cómo se repartió `server.mjs` en módulos bajo `model-router/server/` (ronda 14) está en [`docs/server-internals.md`](docs/server-internals.md) y en [`docs/architecture.md`](docs/architecture.md).

## Documentación

El README es un resumen de inicio rápido. El detalle vive en documentos modulares bajo `docs/`, todos bilingües (ES/EN) y mantenidos junto al código:

| Documento | Contenido |
| --- | --- |
| `docs/architecture.md` | Índice de la arquitectura tras la división modular de la ronda 14 (issue #306) con diagrama mermaid del pipeline completo (issue #841); los ficheros temáticos viven en `docs/architecture/` (issue #498): `routing.md`, `server.md`, `renderer.md`, `data-pipeline.md`. |
| `docs/branch-protection.md` | Cómo se aplican y verifican las reglas de protección de `main`. |
| `docs/golden-files.md` | Los pines dorados del renderer: qué son, el gate de CI y el flujo de regeneración controlada (issue #261). |
| `docs/token-threat-model.md` | Modelo de amenaza del token loopback por instancia, incluido el plano de datos de terceros (issues #219/#338). |
| `docs/model-data.md` | Origen de los datos de benchmarks, fabricante, precio y velocidad, sus créditos, el refresco semanal y el manifiesto de integridad (issue #337). |
| `docs/catalog-ui.md` | Comportamiento del catálogo de sesión: cascada de fabricante, precio y benchmarks, recomendación, filtro por fabricante y pestaña 3D (issue #337). |
| `docs/configuration.md` | Configuración en detalle: fijación permanente sin la extensión, Auto, proveedores externos y cadenas de fallback (issue #337). |
| `docs/server-internals.md` | Interior del servidor: timeout de inactividad por petición (issue #278) y la estructura modular de la ronda 14 (issue #337). |
| `docs/sdk-contract.md` | Contrato del SDK de Copilot: qué superficies de `@github/copilot-sdk/extension` fijan los contract tests y cómo falla CI ante un drift (issue #501). |
| `docs/repo-hygiene.md` | Higiene del repositorio: política y scripts de limpieza de ramas (`scripts/prune-branches.mjs` y `scripts/cleanup-task-branches.mjs`) (issues #459 y #531). |
| `docs/testing.md` | Gates de pruebas locales: comandos, seams de test, cifras del README, política de Node.js y presupuestos de timing (issue #923, partiendo #337).
| `docs/ci.md` | Qué ejecuta CI y sus políticas: cobertura, disparo de releases, pin de actions, auditoría, gate de arranque y validación YAML (issue #923, partiendo #337).
| `docs/e2e.md` | Tandas end-to-end y benches de performance: renderer, hot-paths, cold start, reintento acotado y latencia de rutas (issue #923, partiendo #337). |
| `docs/snapshot-weight-strategy.md` | Decisión de peso de `models-enriched.json`: métricas medidas, campos que más bytes cuestan y disparadores de revisión (issue #468). |
| `docs/theming.md` | Cómo el panel sigue el tema de VS Code: tokens `--vscode-*` en `styles-theme.mjs` y conmutación en caliente (issue #641). |
| `docs/troubleshooting.md` | Manual de operaciones: conflictos de lock 412, fallos del startup-perf-gate, reintentos de npm audit en CI y depuración de conexiones SSE (issue #573). |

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
- **Round 21 — kill-switch por proveedor** (issue #643): `MODEL_ROUTER_DISABLED_PROVIDERS`
  excluye proveedores del catálogo y de las sugerencias de pin para degradar con
  elegancia; detalle en [`docs/configuration.md`](docs/configuration.md).
- **Round 21 — single-flight** (issue #640): las llamadas concurrentes al servidor se
  coalescen en una única invocación aguas arriba (`model-router/single-flight.mjs`).
- **Round 21 — exportación/importación de perfiles** (issue #642): `GET /routers/export`
  y `POST /routers/import` con saneado de secretos y **Deshacer**; documentado en la
  sección **Configuración**.
- **Round 21 — tema de VS Code** (issue #641): el panel nunca fija su paleta y sigue los
  tokens `--vscode-*`; referencia completa en [`docs/theming.md`](docs/theming.md).

## Disponibilidad en tiempo de ejecución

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

[![CI](https://github.com/svg153/copilot-model-router/actions/workflows/ci.yml/badge.svg)](https://github.com/svg153/copilot-model-router/actions/workflows/ci.yml)

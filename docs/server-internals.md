# Loopback server internals / Interior del servidor loopback

> Bilingual reference (ES/EN) split out of the README by issue #337.
> Implementation-level behaviour of the local server that is not needed to use the extension: the per-request idle timeout added by issue #278 and the round-14 module split.
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337.
> Comportamiento de nivel de implementación del servidor local que no hace falta para usar la extensión: el timeout de inactividad por petición de la issue #278 y la división modular de la ronda 14.

---

## 1. Per-request timeout and slow-client defense (issue #278) / Timeout por solicitud y defensa anti *slow-client* (issue #278)

The loopback server applies a per-request timeout so a stalled client cannot hold a connection
open indefinitely. The semantics are **idle-only**: the timer re-arms on every chunk that arrives on
the socket (`req.setTimeout`), so it measures "time without movement", not the total request duration.
On expiry it answers **408** with a sanitized JSON body (`{ "error": "..." }`, no path, no timer
internals) and `Cache-Control: no-store`, then destroys the socket. Default threshold: 30 s of inactivity.

- **SSE connections (`/events`) are deliberately exempt**: the server keeps
  `server.requestTimeout = 0` (Node's native timeout disabled) and the handler does not arm the idle
  timer for `text/event-stream` responses, since a live stream is idle by design between heartbeats and a
  timeout would sever it. The stream is protected instead by its own rules: the 4-slot cap, the ~20 s
  `: ping` heartbeat and release on `close`/`error`.
- `headersTimeoutMs` (60 s) and `keepAliveTimeoutMs` (5 s) additionally cover the connection phases that
  run before a request handler exists (slow headers, idle keep-alive).
- **What the client should do**: treat the 408 as recoverable and retry. A stalled request is not a data
  failure; the body is a generic JSON, not a route-dependent internal detail.

ES: timeout por solicitud y defensa anti *slow-client* (issue #278). El servidor loopback aplica un timeout
por petición con semántica de solo inactividad (*idle-only*): el temporizador se rearma con cada bloque de
bytes que entra por el socket, de modo que mide tiempo sin movimiento, no la duración total. Al vencer responde
408 con un cuerpo JSON saneado y `Cache-Control: no-store` y destruye el socket. Las conexiones SSE quedan exentas
a propósito (`server.requestTimeout = 0`); el cliente debe tratar el 408 como recuperable y reintentar.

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

## 2. Modular server architecture (round 14) / Arquitectura modular del servidor (ronda 14)

Round 14 split the monolithic `server.mjs` handler (~781 lines) into focused
modules under `model-router/server/`, wired by the `model-router/server.mjs` entry
point (`startServer(deps)`), which mints the per-instance token, arms the
connection limits, runs the startup `reconcile()` and listens on an ephemeral
`127.0.0.1` port. The dependency graph (an arrow means "imports") is acyclic:

```mermaid
graph TD
    SRV["server.mjs — entry: token, limits, listen"] --> RT["server/routes.mjs — GET/POST dispatcher"]
    SRV --> SSE["server/sse.mjs — broadcast + /events"]
    SRV --> PERS["server/persistence.mjs — post-persist degradation"]
    SRV --> HTTP["server/http.mjs — HTTP primitives + sanitization"]
    RT --> SSE
    RT --> HTTP
    RT --> RDOM["server/routes/ — domain route modules (#842)"]
    RDOM --> HTTP
    RDOM --> SSE
    PERS --> SSE
    SSE --> HTTP
```

Module responsibilities:

- **`routes.mjs` — HTTP handlers**: `createRequestHandler(ctx)` returns the
  `handle(req, res)` that applies the transport guards (`Host` → 403, POST token →
  403, idle timer → 408) and dispatches every endpoint; it delegates `GET /events`
  to `sse.mjs`. Since issue #842 it is a thin aggregator: the endpoint handlers
  live in the domain modules under `server/routes/` (`guards`, `events`,
  `routing`, `catalog`, `routers`, `routers-read`, `meta`, `reply`), composed
  without behavior changes.
- **`sse.mjs` — Server-Sent Events**: `broadcastRouting` pushes the `event: routing`
  frame to live clients; `connect` opens `/events` with a token gate (403), slot
  admission (503, max 4) and a ~20 s `: ping` heartbeat.
- **`persistence.mjs` — routing.json post-persist I/O**: `notifyAfterPersist` runs
  the settings push and the broadcast after `routing.json` is written; a failure
  degrades to a 200 with `warning`/`warningCode` instead of a 500 (issue #120).
- **`http.mjs` — shared primitives**: `sendJson` (always `no-store`), `tokenMatches`
  (constant-time compare), `readBody` (256 KiB cap) and the error sanitizers
  (`formatErrorForLog`, `redactToken`, `scrubPaths`).

Import layering: `http.mjs` depends on no other `server/*` module; `sse.mjs` and
`persistence.mjs` sit on top of it; `routes.mjs` composes them; `server.mjs` wires
everything (**http → sse/persistence → routes → server**). The full server
contract (endpoints, status codes, `no-store`, `ClientError` and troubleshooting)
lives in [`architecture.md`](architecture.md) → [`architecture/server.md`](architecture/server.md).

ES: en la ronda 14 el manejador monolítico de `server.mjs` (~781 líneas) se dividió
en módulos bajo `model-router/server/` conectados por el punto de entrada
`model-router/server.mjs`: `routes.mjs` (manejadores y despacho HTTP, aplica `Host`
403 / token 403 / inactividad 408), `sse.mjs` (Server-Sent Events: `broadcastRouting`
y `connect` con guardián de token 403 y admisión por plazas 503), `persistence.mjs`
(I/O post-persistencia de `routing.json`, degrada a 200 con `warning`) y `http.mjs`
(primitivas y saneo). El estrato es acíclico (**http → sse/persistence → routes →
server**) y el contrato completo está en [`architecture.md`](architecture.md) → [`architecture/server.md`](architecture/server.md).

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
    RT --> RDOM["server/routes/ — módulos de dominio de rutas (#842)"]
    RDOM --> HTTP
    RDOM --> SSE
    PERS --> SSE
    SSE --> HTTP
```

Responsabilidades de cada módulo:

- **`routes.mjs` — manejadores HTTP**: `createRequestHandler(ctx)` devuelve el
  `handle(req, res)` que aplica las guardas de transporte (`Host` → 403, token de
  POST → 403, temporizador de inactividad → 408) y despacha cada endpoint; delega
  `GET /events` en `sse.mjs`. Desde la issue #842 es un agregado delgado: los
  manejadores de endpoints viven en los módulos de dominio bajo `server/routes/`
  (`guards`, `events`, `routing`, `catalog`, `routers`, `routers-read`, `meta`,
  `reply`), compuestos sin cambios de comportamiento.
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
[`architecture.md`](architecture.md) → [`architecture/server.md`](architecture/server.md).

EN: round 14 split the monolithic `server.mjs` handler (~781 lines) into focused
modules under `model-router/server/`, wired by the `model-router/server.mjs` entry
point (`startServer(deps)`), which mints the per-instance token, arms the
connection limits, runs the startup `reconcile()` and listens on an ephemeral
`127.0.0.1` port. The dependency graph (an arrow means "imports") is acyclic; the
same Mermaid diagram above applies. Module responsibilities:

- **`routes.mjs` — HTTP handlers**: `createRequestHandler(ctx)` returns the
  `handle(req, res)` that applies the transport guards (`Host` → 403, POST token →
  403, idle timer → 408) and dispatches each endpoint; it delegates `GET /events`
  to `sse.mjs`. Since issue #842 it is a thin aggregator: the endpoint handlers
  live in the domain modules under `server/routes/` (`guards`, `events`,
  `routing`, `catalog`, `routers`, `routers-read`, `meta`, `reply`), composed
  without behavior changes.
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
lives in [`architecture.md`](architecture.md) → [`architecture/server.md`](architecture/server.md).

## 3. Catalog single-flight coalescing (issue #640) / Coalescencia single-flight del catálogo (issue #640)

`model-router/single-flight.mjs` exports `singleFlight(fn)`, a generic
promise-coalescing wrapper: when `fn` is called concurrently, only one invocation
is launched and all callers share the same promise.

In `extension.mjs`, `fetchCatalog` uses `singleFlight` to wrap its core fetch
logic (enrichment load + upstream model-list RPC + normalization + cache write).
The TTL cache check (60 s) remains the first gate. When the cache is stale and
N concurrent callers request the catalog simultaneously (e.g. N open canvas tabs
refreshing), only one upstream fetch is launched; the remaining N−1 callers
receive the same result. This reduces upstream load and latency without changing
the public contract:

- **Same signature**: `fetchCatalog(session, { refresh, providerLabels, refreshData })`.
- **Same error behavior**: upstream failures still degrade to the fallback catalog.
- **Same cache semantics**: the TTL cache is unchanged; single-flight only
  coalesces calls that reach the fetch path.

ES: `singleFlight(fn)` es un wrapper de coalescencia de promesas: cuando `fn` se
llama concurrentemente, solo se lanza una invocación y todos los llamantes
comparten la misma promesa. En `extension.mjs`, `fetchCatalog` usa `singleFlight`
para envolver su lógica de fetch (enriquecimiento + RPC de lista de modelos +
normalización + escritura en caché). El check de TTL (60 s) sigue siendo la
primera puerta. Cuando la caché está vencida y N llamantes concurrentes piden el
catálogo a la vez, solo se lanza un fetch upstream; los N−1 restantes reciben el
mismo resultado. El contrato público no cambia: misma firma, mismos errores,
misma semántica de caché.

EN: `singleFlight(fn)` is a promise-coalescing wrapper: when `fn` is called
concurrently, only one invocation is launched and all callers share the same
promise. In `extension.mjs`, `fetchCatalog` uses `singleFlight` to wrap its core
fetch logic (enrichment load + upstream model-list RPC + normalization + cache
write). The TTL cache check (60 s) remains the first gate. When the cache is
stale and N concurrent callers request the catalog simultaneously, only one
upstream fetch is launched; the remaining N−1 callers receive the same result.
The public contract is unchanged: same signature, same error behavior, same cache
semantics.

## 4. History and metrics durability (issues #821 / #898) / Durabilidad del historial y las métricas (issues #821 / #898)

Issue #898 changed the #821 design: the decision log is now **durable**, while
the metrics counters stay volatile.

- **History (durable)**: `model-router/persistence/history-store.mjs`
  (`createPersistentRoutingHistory`) wraps the pure in-memory tracker
  (`persistence/history.mjs`, `createRoutingHistory`). Every landed mutation
  appends in memory AND rewrites `artifacts/routing-history.json` atomically
  (the same `writeAtomic` tmp+rename path `routing.json` uses, #127/#164). At
  boot the server calls `restore()`, which re-seeds the log from disk — the
  decision log **survives restarts**. The cap is
  `ROUTING_HISTORY_MAX_ENTRIES` (default **500**, env-overridable); past the
  cap the oldest entries are dropped FIFO, in memory and on disk alike.
  Entries only ever carry `{ at, event, router }` strings — no provider text,
  no error messages, no paths — and restore drops any field outside that
  whitelist, so a tampered file cannot smuggle raw error text back in. A
  corrupt file is quarantined to `routing-history.json.corrupt` (#843 pattern)
  and the log starts empty; a failed persist never breaks the mutation that
  triggered it. `GET /routers/metrics` exposes the persistence state as
  `persistence: { persisted, entries, cap, file }` (basename only). Since
  issue #915 the log is also canvas-visible: `GET /routers/history`
  (token-guarded, `?limit` curated) lists the persisted entries newest-first
  and `POST /routers/history/restore` pops the newest undo snapshot behind a
  guarded `baseRevision` check — see the endpoint table in
  `docs/architecture/server.md`.
- **Metrics (volatile)**: the `applyOk`/`applyFail`/`importOk`/`undoOk`
  counters and the per-router LRU map (`ROUTER_METRICS_MAX_ROUTERS`, 200) are
  still in-memory only and reset on restart — by design, not a gap.

ES: la issue #898 cambió el diseño de la #821: el registro de decisiones ahora
es **duradero**, mientras los contadores de métricas siguen siendo volátiles.

- **Historial (duradero)**: `model-router/persistence/history-store.mjs`
  (`createPersistentRoutingHistory`) envuelve al tracker puro en memoria
  (`persistence/history.mjs`, `createRoutingHistory`). Cada mutación
  confirmada appendea en memoria Y reescribe `artifacts/routing-history.json`
  de forma atómica (la misma ruta `writeAtomic` tmp+rename que `routing.json`,
  #127/#164). Al arrancar el servidor llama a `restore()`, que re-siembra el
  registro desde disco — el log de decisiones **sobrevive a los reinicios**. El
  cap es `ROUTING_HISTORY_MAX_ENTRIES` (**500** por defecto, sobrescribible por
  env); al superarlo se descartan las entradas más antiguas FIFO, en memoria y
  en disco por igual. Las entradas solo llevan las cadenas `{ at, event,
  router }` — nada de texto del proveedor, mensajes de error ni rutas — y
  restore descarta cualquier campo fuera de esa whitelist, así que un archivo
  manipulado no puede colar texto crudo de errores. Un archivo corrupto se
  cuarentena en `routing-history.json.corrupt` (patrón #843) y el registro
  arranca vacío; un fallo al persistir nunca rompe la mutación que lo
  disparó. `GET /routers/metrics` expone el estado de persistencia como
  `persistence: { persisted, entries, cap, file }` (solo el basename). Desde
  el issue #915 el registro también es visible en el canvas:
  `GET /routers/history` (con token, `?limit` curado) lista las entradas
  persistidas más recientes primero, y `POST /routers/history/restore`
  revuelve el snapshot de deshacer más reciente tras comprobar un
  `baseRevision` guardado — ver la tabla de endpoints en
  `docs/architecture/server.md`.
- **Métricas (volátiles)**: los contadores `applyOk`/`applyFail`/`importOk`/
  `undoOk` y el mapa LRU por router (`ROUTER_METRICS_MAX_ROUTERS`, 200) siguen
  siendo solo de memoria y se reinician al reiniciar — por diseño, no un hueco.

---

## 5. `/diagnostics` observability endpoint (issue #918) / Endpoint de observabilidad `/diagnostics` (issue #918)

EN: `GET /diagnostics` (token-guarded like `/failover/export`, `no-store`,
30/min budget in `DEFAULT_ROUTE_RATE_LIMITS`) answers one aggregate-only JSON
snapshot — no bucket keys, no tokens, no request text:

- `rateLimits` — 429 tallies per gated pathname plus one total per transport
  gate (`route` = the #801 GET gate, `post` = the #751 POST gate). Counting
  happens in `server/routes/guards.mjs` exactly where a denial is answered, so
  the tally can never drift from the gate that produced it. The bucket key
  (hashed token or client address) never enters the counter module.
- `normalizationCache` — hits/misses/evictions of the #894
  `normalizeRoutingModels` TTL cache plus `hitRatio` = hits/(hits+misses),
  `null` until the first lookup so an idle server never reports a misleading 0.
- `failoverTrailStore` — the live size of the bounded failover-trail store
  (`failoverTrailSize()`) next to its `FAILOVER_TRAIL_HISTORY_MAX` cap.

The counting logic lives in a pure module (`server/diagnostics.mjs`:
`createDiagnostics()` + `buildDiagnosticsSnapshot`); the route factory is
`server/routes/diagnostics.mjs`. Tests: `test/diagnostics.test.mjs`.

ES: `GET /diagnostics` (con token, igual que `/failover/export`, `no-store`,
presupuesto 30/min en `DEFAULT_ROUTE_RATE_LIMITS`) responde un único snapshot
JSON de solo agregados — sin claves de bucket, sin tokens, sin texto de
peticiones:

- `rateLimits` — contadores de 429 por ruta con gate y un total por guarda de
  transporte (`route` = la gate GET de la #801, `post` = la gate POST de la
  #751). El conteo ocurre en `server/routes/guards.mjs` exactamente donde se
  responde la denegación, así que el contador nunca se desvía de la gate que lo
  produjo. La clave del bucket (token hasheado o dirección del cliente) nunca
  entra al módulo de contadores.
- `normalizationCache` — hits/misses/evictions de la caché TTL
  `normalizeRoutingModels` de la #894 más `hitRatio` = hits/(hits+misses),
  `null` hasta la primera consulta para que un servidor idle nunca reporte un
  0 engañoso.
- `failoverTrailStore` — el tamaño vivo del store acotado de failover trail
  (`failoverTrailSize()`) junto a su cap `FAILOVER_TRAIL_HISTORY_MAX`.

La lógica de conteo vive en un módulo puro (`server/diagnostics.mjs`:
`createDiagnostics()` + `buildDiagnosticsSnapshot`); la factory de la ruta es
`server/routes/diagnostics.mjs`. Tests: `test/diagnostics.test.mjs`.

---

## 6. `/compare/models` cost/latency comparator (issue #943) / Comparador coste/latencia `/compare/models` (issue #943)

EN: `GET /compare/models` (token-guarded like `/diagnostics`, `no-store`,
30/min budget) answers one flat row per catalog model — cost + latency:

- `models[]` — `{ id, label, vendor, cost: { input, output }, latencyMs, trend }`.
  Cost comes from the same kill-switched catalog fetch as `GET /catalog`;
  `latencyMs` comes from the opt-in #919 latency-probe snapshot
  (`failoverLatencySnapshot()` in `failover-trail-store.mjs`), so no new
  network call is ever made. While the probe is off the snapshot is empty and
  every `latencyMs` stays `null` — the renderer's «Comparar» section shows
  «n/d» in that column.
- `trend` (issue #961) — `{ samples, avg, min, max, recent } | null`, aggregated per
  model (`compare.mjs` `buildLatencyTrend`) from the persisted probe ring in
  `latency-history.json`: every probe recording feeds the capped store
  (`persistence/latency-history-store.mjs`, default cap 500 samples,
  `MODEL_ROUTER_LATENCY_HISTORY_MAX` override) through the
  `setLatencyHistorySink` seam, and `server.mjs` restores it at boot, so the
  samples survive restarts. `null` while the model was never probed — the
  renderer shows «n/d». `recent` (issue #979) is the ring tail — the newest
  up to 24 rounded latencies (`LATENCY_TREND_SPARK_SAMPLES`), oldest-first —
  that the renderer draws as a decorative text sparkline in the trend cell;
  the payload never ships the whole (up-to-500) history.
- Rows dedupe by model id (first occurrence wins); non-finite prices become
  `null` instead of NaN; malformed probe entries are dropped. Only ids,
  labels, vendors and numbers leave the server — never provider error text.

The merge logic lives in the pure module `compare.mjs`
(`buildModelComparison(catalog, latencySnapshot, latencyHistory)`); the route factory is
`server/routes/compare.mjs`. The renderer chunk is
`renderer/client-compare.mjs`, served on demand at `/panels/compare.js` when
the Bench tab first activates. Tests: `test/compare.test.mjs`,
`test/latency-history-store.test.mjs`.

ES: `GET /compare/models` (con token, igual que `/diagnostics`, `no-store`,
presupuesto 30/min) responde una fila plana por modelo del catálogo — coste +
latencia:

- `models[]` — `{ id, label, vendor, cost: { input, output }, latencyMs, trend }`.
  El coste sale del mismo fetch de catálogo con kill-switch que `GET
  /catalog`; `latencyMs` sale del snapshot de la sonda de latencia opt-in de
  la #919 (`failoverLatencySnapshot()` en `failover-trail-store.mjs`), así que
  nunca se hace una llamada de red nueva. Mientras la sonda esté desactivada
  el snapshot está vacío y todos los `latencyMs` quedan en `null` — la sección
  «Comparar» del renderer muestra «n/d» en esa columna.
- `trend` (issue #961) — `{ samples, avg, min, max, recent } | null`, agregado por
  modelo (`buildLatencyTrend` en `compare.mjs`) desde el anillo persistido de
  la sonda en `latency-history.json`: cada grabación de la sonda alimenta el
  store acotado (`persistence/latency-history-store.mjs`, cap por defecto 500
  muestras, override `MODEL_ROUTER_LATENCY_HISTORY_MAX`) vía el seam
  `setLatencyHistorySink`, y `server.mjs` lo restaura al arrancar, así que las
  muestras sobreviven a los reinicios. `null` mientras el modelo nunca haya
  sido sondeado — el renderer muestra «n/d». `recent` (issue #979) es la cola
  del anillo — las hasta 24 latencias más recientes redondeadas
  (`LATENCY_TREND_SPARK_SAMPLES`), de la más antigua a la más nueva — que el
  renderer pinta como sparkline de texto decorativa en la celda de tendencia;
  el payload nunca envía el histórico completo (hasta 500).
- Las filas se deduplican por id de modelo (gana la primera aparición); los
  precios no finitos se vuelven `null` en vez de NaN; las entradas malformadas
  de la sonda se descartan. Del servidor solo salen ids, etiquetas, vendors y
  números — nunca texto de error de proveedores.

La lógica de merge vive en el módulo puro `compare.mjs`
(`buildModelComparison(catalog, latencySnapshot, latencyHistory)`); la factory de la ruta es
`server/routes/compare.mjs`. El chunk del renderer es
`renderer/client-compare.mjs`, servido a demanda en `/panels/compare.js` cuando
la pestaña Comparativa se activa por primera vez. Tests:
`test/compare.test.mjs`, `test/latency-history-store.test.mjs`.

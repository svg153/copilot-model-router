# Server / Servidor

> Bilingual reference (ES/EN) — server entry point, modules, contract, and troubleshooting.
> Referencia bilingüe (ES/EN) — punto de entrada del servidor, módulos, contrato y solución de problemas.

Part of [`docs/architecture.md`](../architecture.md).

---

## `model-router/server.mjs` — entry point / punto de entrada

- Mints the per-instance secret: `randomBytes(16).toString("hex")` and stores it
  in the live registry `entry = { server, url, clients, token, heartbeats,
  boundPort }`. It reaches the canvas only through the rendered HTML
  (`BOOT.routerToken`).
- Arms the anti slow-client limits: `server.requestTimeout = 0` (idle-only
  semantics live in `routes.mjs`), `headersTimeout` (60 s) and `keepAliveTimeout`
  (5 s); all overridable through `startServer(deps)` for tests.
- Runs the startup `reconcile()` hook (rename recovery) before the first routers
  read is served; a failing reconcile is logged machine-locally, never fatal.
- Installs the top-level `createServer((req, res) => handle(req, res).catch(...))`
  that turns any escaping rejection into a sanitized generic **500**.
- Re-exports the log sanitizers (`debugStacksEnabled`, `formatErrorForLog`,
  `redactToken`, `scrubPaths`) so existing consumers keep importing them here.

- Cuña el secreto por instancia: `randomBytes(16).toString("hex")` y lo guarda en
  el registro vivo `entry = { server, url, clients, token, heartbeats,
  boundPort }`. Solo llega al canvas a través del HTML renderizado
  (`BOOT.routerToken`).
- Arma los límites anti *slow-client*: `server.requestTimeout = 0` (la semántica
  de solo-inactividad vive en `routes.mjs`), `headersTimeout` (60 s) y
  `keepAliveTimeout` (5 s); todos anulables vía `startServer(deps)` para pruebas.
- Ejecuta el gancho de arranque `reconcile()` (recuperación de renombrados) antes
  de servir la primera lectura de routers; un reconcile que falla se registra en
  el log local, nunca es fatal.
- Instala el `createServer((req, res) => handle(req, res).catch(...))` de nivel
  superior que convierte cualquier rechazo que escape en un **500** genérico
  sanado.
- Reexporta los saneadores de log (`debugStacksEnabled`, `formatErrorForLog`,
  `redactToken`, `scrubPaths`) para que los consumidores existentes sigan
  importándolos desde aquí.

### `model-router/server/http.mjs` — HTTP + error-sanitization primitives

- `sendJson(res, status, payload)` — always sends `Cache-Control: no-store`.
- `tokenMatches(candidate, expected)` — constant-time compare via SHA-256 hashing.
- `readBody(req)` — caps the body at `MAX_BODY_BYTES` (256 KiB), throws a
  `ClientError` on oversize or invalid JSON.
- Error sanitization: `GENERIC_INTERNAL_ERROR`, `REQUEST_TIMEOUT_ERROR`, the
  `REQUEST_TIMED_OUT` symbol, `debugStacksEnabled`, `scrubPaths`, `redactToken`,
  `formatErrorForLog`.
- Issue #801 per-route rate limiting: `DEFAULT_ROUTE_RATE_LIMITS` freezes
  per-path budgets for the token-free GET surface (120/min state reads, 60/min
  `/catalog` + `/data`, 30/min exports + `/failover/export` + `/routing/import` +
  `/routers/apply-preview` + `/routers/playground` + `/diagnostics` (issue #918) +
  `/compare/models` (issue #943));
  paths absent
  from the map (SSE `/events`, `/vendor/*`, 404s) stay ungated.
  `resolveRouteRateLimit(pathname)` does an own-property lookup (never an
  inherited key) and returns 0 — "ungated" — for missing/non-positive values.
  `createRouteRateLimiter({ limits, windowMs, maxKeys, now })` builds one inner
  `createRateLimiter` (the #751/#761 factory) per gated pathname, lazily, so
  every route keeps an independent budget and bucket map keyed by `rateLimitKey`.
  The exceeded budget answers the same curated 429 as the POST gate
  (`RATE_LIMITED_ERROR`) plus `Retry-After`, `RateLimit-Limit` and
  `RateLimit-Remaining` headers. Memory-only, no new dependencies.
  Issue #814: the table is env-overridable via `ROUTE_RATE_LIMITS_JSON`
  (`resolveRouteRateLimits`): strict JSON of path → non-negative integer,
  invalid values fall back to the frozen defaults with a warning, and a `0`
  value is the per-route kill-switch (that pathname stays ungated).
- Issue #815 unified `RateLimit-*` headers: both gates (the token-guarded POST
  gate and the per-route GET gate) ship `RateLimit-Limit` +
  `RateLimit-Remaining` on every response that passes the gate (`setRateLimitHeaders`),
  and the full set — `Retry-After` + both headers — on the 429, so a client
  parses one header contract regardless of which gate answered. Ungated
  requests (limit 0, kill-switch) ship no `RateLimit-*` headers, and the bucket
  key never reaches a header or a log.
  **Limitation (deliberate):** buckets are keyed by `req.socket.remoteAddress`
  (or a hash of the supplied token); `X-Forwarded-For` is intentionally NOT
  parsed. Behind a reverse proxy every client appears to come from the proxy
  address and therefore shares one bucket. That trade-off is accepted because
  parsing XFF would let any client spoof its bucket key on this loopback-only
  server, where no trusted proxy tier exists.
- Imports only `node:*` and `ClientError` from `../routing.mjs`; it depends on no
  other `server/*` module, which is what keeps the layer cycle-free.

- `sendJson(res, status, payload)` — siempre envía `Cache-Control: no-store`.
- `tokenMatches(candidate, expected)` — comparación en tiempo constante tras un
  hash SHA-256.
- `readBody(req)` — limita el cuerpo a `MAX_BODY_BYTES` (256 KiB) y lanza un
  `ClientError` si es demasiado grande o JSON inválido.
- Saneo de errores: `GENERIC_INTERNAL_ERROR`, `REQUEST_TIMEOUT_ERROR`, el símbolo
  `REQUEST_TIMED_OUT`, `debugStacksEnabled`, `scrubPaths`, `redactToken`,
  `formatErrorForLog`.
- Rate limiting por ruta (issue #801): `DEFAULT_ROUTE_RATE_LIMITS` fija
  presupuestos por ruta para la superficie GET sin token (120/min en lecturas de
  estado, 60/min en `/catalog` + `/data`, 30/min en exports +
  `/failover/export` + `/routing/import` + `/routers/apply-preview` + `/routers/playground` + `/diagnostics` (issue #918) + `/compare/models` (issue #943)); las rutas ausentes del mapa (SSE `/events`,
  `/vendor/*`, 404) quedan sin gate. `resolveRouteRateLimit(pathname)` busca solo
  propiedades propias (nunca claves heredadas) y devuelve 0 — «sin gate» — para
  valores ausentes/no positivos. `createRouteRateLimiter({ limits, windowMs,
  maxKeys, now })` construye un `createRateLimiter` interno (la factory
  #751/#761) por ruta gated, de forma perezosa, así cada ruta mantiene su propio
  presupuesto y su mapa de buckets con claves `rateLimitKey`. El presupuesto
  superado responde el mismo 429 curado que el gate de POST
  (`RATE_LIMITED_ERROR`) más las cabeceras `Retry-After`, `RateLimit-Limit` y
  `RateLimit-Remaining`. Solo en memoria, sin dependencias nuevas. Desde la
  issue #814 la tabla es sobrescribible por env vía `ROUTE_RATE_LIMITS_JSON`
  (`resolveRouteRateLimits`): JSON estricto de path → entero no negativo, los
  valores inválidos vuelven a los defaults congelados con un aviso, y un valor
  `0` es el kill-switch por ruta (ese pathname queda sin gate).
- Issue #815, cabeceras `RateLimit-*` unificadas: los dos gates (el gate de
  POST con token y el gate GET por ruta) envían `RateLimit-Limit` +
  `RateLimit-Remaining` en toda respuesta que pasa el gate
  (`setRateLimitHeaders`), y el set completo — `Retry-After` + ambas cabeceras —
  en el 429, así el cliente parsea un único contrato de cabeceras sin importar
  qué gate respondió. Las peticiones sin gate (límite 0, kill-switch) no envían
  cabeceras `RateLimit-*`, y la clave del bucket nunca llega a una cabecera ni a
  un log.
  **Limitación (deliberada):** los buckets se clavean por
  `req.socket.remoteAddress` (o un hash del token suministrado);
  `X-Forwarded-For` se ignora a propósito. Detrás de un reverse proxy todos los
  clientes parecen venir de la dirección del proxy y comparten por tanto un solo
  bucket. Este trade-off se acepta porque parsear XFF permitiría a cualquier
  cliente falsear su clave de bucket en este servidor loopback-only, donde no
  existe un proxy de confianza.
- Solo importa `node:*` y `ClientError` desde `../routing.mjs`; no depende de
  ningún otro módulo de `server/*`, y eso es lo que mantiene el estrato libre de
  ciclos.

### `model-router/server/sse.mjs` — Server-Sent Events

- `broadcastRouting(entry, routing, revision, routersUndos)` — writes an
  `event: routing` frame to every live client; a write that throws drops just the
  dead socket and keeps pushing to the rest.
- `connect(entry, req, res, opts)` — the `GET /events` handler: token gate
  (**403** if the `Authorization: Bearer` header is missing/invalid, #467), slot
  admission (**503** once the 4 connections are used), then opens the
  `text/event-stream` with a `retry:` hint and a periodic `: ping` heartbeat.
- Defaults: `SSE_MAX_CONNECTIONS = 4`, `SSE_HEARTBEAT_MS = 20000`,
  `SSE_RETRY_MS = 3000`.
- Imports only `./http.mjs`; the layering gate (`scripts/check-arch-sync.mjs`,
  `npm run check:arch-sync`) rejects **any** other relative import — including
  `../routing.mjs`, not just routes/persistence — so the stratum stays cycle-free.

- `broadcastRouting(entry, routing, revision, routersUndos)` — escribe un frame
  `event: routing` a cada cliente vivo; un write que lanza elimina solo el socket
  muerto y sigue difundiendo al resto.
- `connect(entry, req, res, opts)` — el manejador de `GET /events`: guardián
  de token (**403** si falta el header `Authorization: Bearer` o es inválido, #467),
  admisión por plazas
  (**503** una vez usadas las 4 conexiones) y luego abre el
  `text/event-stream` con una pista `retry:` y un heartbeat `: ping` periódico.
- Valores por defecto: `SSE_MAX_CONNECTIONS = 4`, `SSE_HEARTBEAT_MS = 20000`,
  `SSE_RETRY_MS = 3000`.
- Solo importa `./http.mjs`; el gate de layering (`scripts/check-arch-sync.mjs`,
  `npm run check:arch-sync`) rechaza **cualquier** otro import relativo — incluso
  `../routing.mjs`, no solo routes/persistence — así el estrato queda sin ciclos.

### `model-router/server/persistence.mjs` — post-persistence orchestration

- `createPersistence(ctx)` returns the degradation helpers used by routes after a
  successful write. Once `routing.json` is on disk, a failure in a follow-up step
  must not answer 500, so these degrade to a 200 that still carries the fresh
  revision.
- `notifyAfterPersist({ endpoint, routing, revision })` — runs
  `applySubagentSettings` and the SSE broadcast, isolating each; a throw becomes a
  recorded degradation plus a stable `warningCode` and a bilingual-safe warning
  (the code drives translation; the Spanish text is the fallback).
- `broadcastRoutersDepth(undos)` — pushes a routing frame carrying the routers
  undo-stack depth so other tabs keep their "Deshacer disponible: N" chip in sync
  (issue #181).
- `withDegraded(diag)` — merges the runtime degraded events (bounded to the last
  `DEGRADED_MAX = 25`, sanitized to step + endpoint) into catalog diagnostics.
- Reads routing state and calls the SSE broadcast, but never the HTTP layer, so it
  also stays cycle-free.

- `createPersistence(ctx)` devuelve los ayudantes de degradación que usan las
  rutas tras una escritura correcta. Una vez `routing.json` está en disco, un
  fallo en un paso posterior no debe responder 500, así que degradan a un 200 que
  sigue llevando la revisión nueva.
- `notifyAfterPersist({ endpoint, routing, revision })` — ejecuta
  `applySubagentSettings` y la difusión SSE, aislándolos; un lanzamiento se
  convierte en una degradación registrada más un `warningCode` estable y un aviso
  bilingüe (el código dirige la traducción; el texto en español es el respaldo).
- `broadcastRoutersDepth(undos)` — empuja un frame de enrutado con la profundidad
  de la pila de deshacer de routers para que otras pestañas mantengan su chip
  «Deshacer disponible: N» sincronizado (issue #181).
- `withDegraded(diag)` — fusiona los eventos de degradación en tiempo de ejecución
  (limitados a los últimos `DEGRADED_MAX = 25`, saneados a paso + endpoint) en los
  diagnósticos del catálogo.
- Lee el estado de enrutado y llama a la difusión SSE, pero nunca a la capa HTTP,
  por lo que también se mantiene libre de ciclos.

### `model-router/server/routes.mjs` — HTTP handlers / despachador de rutas

- `createRequestHandler(ctx)` returns the async `handle(req, res)` that dispatches
  every GET/POST to its response and delegates `GET /events` to `sse.mjs`.
- Enforces the transport guards up front: Host allow-list (403), POST token guard
  (403), and the idle request timer (408, SSE exempt).
- Receives all live state and injected dependencies through one context object
  built by `server.mjs`, so the same handler runs in tests without the Copilot SDK
  runtime.

- `createRequestHandler(ctx)` devuelve el `handle(req, res)` asincrónico que
  despacha cada GET/POST a su respuesta y delega `GET /events` a `sse.mjs`.
- Aplica las guardas de transporte al principio: lista permitida de `Host` (403),
  guardián de token en POST (403) y el temporizador de inactividad por petición
  (408, SSE exento).
- Recibe todo el estado vivo y las dependencias inyectadas mediante un único
  objeto de contexto construido por `server.mjs`, de modo que el mismo manejador
  corre en pruebas sin el runtime del SDK de Copilot.

---

## Server contract / Contrato del servidor

Every response is served on loopback with **no CORS** and `Cache-Control:
no-store` on all dynamic GET/SSE/HTML/JSON-error replies. The single deliberate
exception is `/vendor/*` (immutable static three.js, no sensitive data), cached 24 h.

Toda respuesta se sirve por loopback **sin CORS** y con `Cache-Control: no-store`
en todas las respuestas dinámicas GET/SSE/HTML/error JSON. La única excepción
deliberada es `/vendor/*` (three.js estático inmutable, sin datos sensibles),
cacheable 24 h.

Guards evaluated in order at the top of `handle` (`server/routes.mjs`):

| Guard | Condition | Reply |
| --- | --- | --- |
| Host allow-list | `Host` ≠ `127.0.0.1:<boundPort>` | `403 { error: "unexpected Host" }` |
| POST token | missing/invalid `X-Router-Token` | `403 { error: "missing or invalid X-Router-Token" }` |
| Idle timeout | no bytes for 30 s (SSE exempt) | `408 { error: REQUEST_TIMEOUT_ERROR }` |

Endpoints (from `server/routes.mjs` and `server/sse.mjs`):

| Method | Path | Success | Notable errors |
| --- | --- | --- | --- |
| GET | `/`, `/index.html` | `200` HTML (embeds `BOOT.routerToken`) | `500` generic |
| GET | `/routing` | `200 { routing, revision }` | `500` generic |
| GET | `/defaults` | `200 { routing }` | `500` generic |
| GET | `/catalog` | `200 { catalog, diagnostics }` | `500` generic |
| GET | `/data` | `200` benchmarks | `500` generic |
| GET | `/routers` | `200 { routers, revision, undos }` | `500` generic |
| GET | `/routers/metrics` | `200 { history, metrics, persistence }` — append-only routing-change history + in-memory per-router metrics, read-only (issue #786; `persistence` state added by #898) | `401` `invalid-router-token` (missing/invalid `X-Router-Token`), `500` generic |
| GET | `/routers/history` | `200 { entries, limit, revision, undos, persistence }` — the persisted routing-change log as `{ at, event, router }` triples, newest-first (issue #915) | `401` `invalid-router-token` (missing/invalid `X-Router-Token`), `400` `routers-history-bad-limit` (non-integer/`< 1` `?limit`, clamped to 200), `500` generic |
| GET | `/failover/export` | `200 { exportedAt, lastTrail, trails, history, limit }` — sanitized failover trail + bounded histories as an offline-analysis JSON export (issue #891; sanitized by `failover-trail.mjs` and the routing history, no provider error text) | `401` `invalid-router-token` (missing/invalid `X-Router-Token`), `400` `failover-export-bad-limit` / `failover-export-too-large`, `500` generic |
| GET | `/diagnostics` | `200 { generatedAt, rateLimits: { byPath, routeGate, postGate }, normalizationCache: { hits, misses, evictions, entries, ttlMs, hitRatio }, failoverTrailStore: { entries, historyMax } }` — aggregate-only observability: 429 tallies per gated pathname (recorded by both transport gates, never bucket keys), the #894 normalize-cache hit ratio (`null` before the first lookup) and the bounded trail-store size (issue #918; pure module `server/diagnostics.mjs`, route `server/routes/diagnostics.mjs`, 30/min budget) | `401` `invalid-router-token` (missing/invalid `X-Router-Token`), `429` rate-limited (30/min), `500` generic |
| GET | `/compare/models` | `200 { models: [{ id, label, vendor, cost: { input, output }, latencyMs, trend }] }` — one row per catalog model merged with the opt-in latency-probe snapshot (#919); `latencyMs` is `null` (renderer: «n/d») while the probe is off; `trend` is `{ samples, avg, min, max, recent } | null`, aggregated from the persisted probe ring (`latency-history.json`, issue #961) — `null` while the model was never probed; `recent` (issue #979) is the ring tail (newest ≤24 rounded latencies, oldest-first) the renderer draws as a text sparkline; no new network calls (issue #943; pure module `compare.mjs`, route `server/routes/compare.mjs`, 30/min budget) | `401` `invalid-router-token` (missing/invalid `X-Router-Token`), `429` rate-limited (30/min), `500` generic |
| GET | `/routers/export` | `200` sanitized profile (issue #642) | `500` generic |
| POST | `/routers/import` | `200 { routing, revision, routers, undos, applied }` (issue #642) | `412` revision conflict, `400` `ClientError`, `500` generic |
| GET | `/routers/export-router` | `200` whitelisted single-router profile (issue #736) | `400` `ClientError`, `500` generic |
| POST | `/routers/import-router` | `200 { router, revision, undos }` (issue #736) | `412` revision conflict, `400` `ClientError`, `500` generic |
| GET | `/routers/export-bulk` | `200` whitelisted bulk profile of the selected routers (issue #750) | `400` `ClientError`, `500` generic |
| POST | `/routers/import-bulk` | `200 { results, imported, revision, undos }` (issue #750) | `412` revision conflict, `400` `ClientError` (with `items` on `bulk-router-profile-invalid-items`; `bulk-router-profile-too-many-items` / `bulk-router-profile-payload-too-large` on the issue #764 caps), `500` generic |
| GET | `/routers/apply-preview` | `200 { preview, name, before, routing, diff, unresolved, matched }` — dry-run de `POST /routers/apply`, sin persistir nada (issue #772) | `404` `router-not-found` (nombre inexistente), `400` `no-routers-to-apply` / `ClientError`, `500` generic |
| GET | `/routers/playground` | `200 { router, route, model, effort, reason }` — dry-run determinista de la decisión de un router, sin tocar providers ni disco (issue #896) | `404` `router-not-found`, `400` `playground-empty-prompt` / `playground-prompt-unsafe` / `playground-router-ambiguous` / `playground-no-routers`, `500` generic |
| GET | `/events` | `200 text/event-stream` | `403` bad token, `503` slot cap |
| GET | `/vendor/<name>.js` | `200` (cacheable) | `404` not bundled / invalid name |
| GET | `/panels/<name>.js` | `200 text/javascript` — on-demand panel chunk assembled server-side by `server/panels-lazy.mjs` against the fixed allow-list `PANEL_CHUNK_NAMES` in `server/routes/meta.mjs` (`health`, `history`, `guide`, `compare`, `scene`, `bench-panel`, `routers`; issues #920 → #981), served `no-store` with no path walking; the renderer fetches them via `ensurePanelChunk` when the tab activates (detail in `docs/architecture/renderer.md`) | `404` `not-found` (unknown name), `500` generic |
| POST | `/routing/import` | `200 { dryRun, preview, revision }` (dry-run por defecto; persiste nada) o `200 { routing, revision, applied, dryRun: false }` con `dryRun: false` + `confirm: true` (issue #916) | `412` revision conflict, `400` `ClientError` (`routing-import-too-large` / `routing-import-bad-json` / `routing-import-invalid` / `routing-import-unknown-fields` / `pins-unconfirmed` / `profile-prompt-unsafe`), `500` generic |
| POST | `/routing`, `/reset`, `/undo` | `200 { routing, revision, applied }` | `412` revision conflict (see below), `400` `ClientError`, `500` generic |
| POST | `/routers/save`, `/routers/delete`, `/routers/undo`, `/routers/apply` | `200` result | `412` revision conflict (see below), `400` `ClientError`, `500` generic; unknown `/routers/*` → `404` |
| POST | `/routers/history/restore` | `200 { routers, revision, undos }` — pops the newest undo snapshot through a guarded `baseRevision` check; same reply shape as `/routers/undo` (issue #915) | `412` revision conflict, `400` `no-undo-snapshot` / `ClientError`, `500` generic |
| — | any other path | — | `404 { error: "not found" }` |

Error contract (issues #108/#116/#120): only curated `ClientError` messages reach
the canvas (validation → 400, revision conflict → 412 with `conflict: true` and
the current state). Since issue #666 curated 400 replies also carry a stable
machine-readable `code` (kebab-case closed set, e.g. `invalid-router-doc`,
`revision-conflict`) next to `error`; the canvas maps known codes to localized
text (`errorCodeDetail` in `renderer/client-actions.mjs`) and unknown codes fall
back to the raw message, so a version skew can never blank errors out. Since
issue #688 every code-tagged error reply (400/408/412) ships **neutral,
non-localized wire text**, and the generic 500 also carries
`code: "internal-error"`; localization lives solely in the canvas map, so no
hardcoded Spanish leaks into HTTP responses. An
unexpected failure replies with a generic 500 and the
detail goes only to the machine-local extension log. Once `routing.json` is
already written, a failure in a *post-persist* step (subagent-settings push or
SSE broadcast) degrades to a **200 carrying the fresh revision** plus a `warning`
and a stable `warningCode`, recorded in the diagnostics.

Contrato de errores (issues #108/#116/#120): al canvas solo llegan los mensajes
`ClientError` curados (validación → 400, conflicto de revisión → 412 con
`conflict: true` y el estado actual). Desde el issue #666 las respuestas 400
curadas llevan además un `code` estable legible por máquina (conjunto cerrado en
kebab-case, p. ej. `invalid-router-doc`, `revision-conflict`) junto a `error`; el
canvas traduce los códigos conocidos a texto localizado (`errorCodeDetail` en
`renderer/client-actions.mjs`) y los desconocidos caen al mensaje crudo, de modo
que un descuadre de versiones nunca deja errores en blanco. Desde el issue #688
toda respuesta de error con `code` (400/408/412) envía **texto neutro en el cable,
no localizado**, y el 500 genérico también lleva `code: "internal-error"`; la
localización vive solo en el mapa del canvas, así ningún español hardcodeado se
cuela en las respuestas HTTP. Un fallo inesperado
responde un 500 genérico
y el detalle va solo al log local de la extensión. Una vez `routing.json` ya está
escrito, un fallo en un paso *post-persistencia* (empuje de ajustes de subagente o
difusión SSE) degrada a un **200 con la revisión nueva** más un `warning` y un
`warningCode` estable, registrado en los diagnósticos.

### 412 revision conflict / conflicto de revisión 412

When a POST carries `baseRevision` — the `routing.json` / routers content
fingerprint (first 16 hex chars of the file-content sha256) the canvas got from
its last GET — the server re-checks it before writing; a mismatch refuses the
write with **412** (optimistic concurrency, issue #182). Every 412 reply carries
`Cache-Control: no-store`.

- `POST /routing`, `/reset`, `/undo` (`server/routes.mjs`): body
  `{ error: "Another write saved changes before you; reload and retry.",
  code: "revision-conflict", conflict: true, routing: <current state>,
  revision: <current fingerprint> }`.
  Since issues #523/#534 the check-and-write run inside `withRoutingLock` (an
  atomic cross-process lock file), so this verdict is **reliable across
  processes**; #548 updated the message accordingly and dropped the old
  "best-effort" caveat. Since issue #688 the wire text is neutral and the
  canvas localizes it via the `revision-conflict` code.
- `POST /routers/*`: body `{ error: "Another write saved changes before you;
  reload and retry.", code: "revision-conflict", conflict: true,
  routers: <current list>, revision: <current fingerprint> }`. Since issue
  #703 the wire text is the same fixed neutral constant as `/routing`
  (`REVISION_CONFLICT_ERROR` in `server/http.mjs`) — never the raw error
  message — and the canvas localizes it via the `revision-conflict` code. Since
  issue #823 the routers mutex composes an atomic cross-process lock file
  (`${ROUTERS_DIR}.lock`, same mechanism as `withRoutingLock`), so the loser of
  a two-process race waits for the lock, re-checks the revision at the commit
  point and reliably receives the 412: cross-process detection here is no longer
  best-effort.

`POST /routers/apply` also serializes (issue #637): its routing.json
read-modify-write runs inside the same `withRoutingLock` cross-process lock as
`POST /routing`, re-reading the file after the lock is held and merging the
router patch on top (last-write-wins within the lock), so a concurrent save can
never silently lose the applied write. Apply never answers **412** — its
contract is to apply the patch; a lock timeout surfaces as the curated
`ClientError` 400 like every other writer.

Routing profile export/import (issue #642): `GET /routers/export` returns a
portable document `{ format: "copilot-model-router-profile", version: 1,
exportedAt, routing, routers }` recursively sanitized so no key matching
`token|secret|password|api[_-]?key|authorization|credential` ever leaves the
machine. `POST /routers/import` validates the schema and every model pin
against the live catalog (400 curated `ClientError` on anything malformed),
replaces `routing.json` verbatim inside `withRoutingLock` — honoring an
optional `baseRevision` with **412** on conflict — and writes each router
behind a single undo snapshot, so the whole import reverts in one
`POST /routers/undo` step.

Single-router export/import (issue #736): `GET /routers/export-router?name=<router>`
returns `{ format: "copilot-model-router-router-profile", version: 1, exportedAt,
router }` built from strict field whitelists (top-level, router document and each
route), so nothing but documented keys — and never anything secret-like — can leave
the machine. `POST /routers/import-router` validates the profile in a fixed order
(shape → `format` → `version` (never echoed back) → unknown top-level fields →
router document and route keys → model pins against the live catalog), answers a
curated `ClientError` 400 on anything malformed (`router-profile-invalid`,
`router-profile-bad-format`, `router-profile-bad-version`,
`router-profile-missing-router`, `router-profile-unknown-fields`,
`router-not-found`, `invalid-router-name`, `pins-unconfirmed`) and writes the
router behind `saveRouter` — honoring `baseRevision` with **412** on conflict and
reverting through the usual routers undo stack.

Bulk export/import with selection (issue #750): `GET
/routers/export-bulk?name=<router>&name=<router>` returns `{ format:
"copilot-model-router-bulk-router-profile", version: 1, exportedAt, routers: [...] }`
with the same strict whitelist and secret sanitizing as the single-router export;
an empty selection answers `400` (`bulk-router-profile-missing-routers`) and an
unknown name `400` (`router-not-found`), never `500`. `POST /routers/import-bulk`
validates the envelope (`bulk-router-profile-invalid`, `bulk-router-profile-bad-format`,
`bulk-router-profile-bad-version` (never echoed back),
`bulk-router-profile-unknown-fields`, `bulk-router-profile-missing-routers`) and
**every item before writing anything** (all-or-nothing on validation): a failed
item answers `400` (`bulk-router-profile-invalid-items`) carrying a per-position
`items` array (`index`, safe `name` or `null`, `ok`, machine code and curated text
— never raw user payloads). The profile also carries each router's `priority`
field (issue #763), so the export→import round-trip preserves the explicit list
order; import validates it exactly like routing-core (safe integer >= 0). Only
when everything validates are the routers written
sequentially behind `saveRouter` (one undo snapshot each); `baseRevision` gates the
first write, so a stale base still surfaces **412**. Issue #760: a failed
intermediate write rolls the whole batch back — routers already written are
restored to their pre-import bytes, the undo levels this run pushed are dropped,
and the failure answers a curated **400** (`bulk-router-profile-write-failed`),
never a raw `500`. `routing.json` is untouched. Issue #764 caps the import as a
DoS surface: before validating or writing anything, a profile with more than
`ROUTER_BULK_IMPORT_MAX_ITEMS` routers (default 200) answers **400**
(`bulk-router-profile-too-many-items`) and a payload larger than
`ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES` (default 2 MiB, measured as UTF-8 bytes of
the received profile) answers **400** (`bulk-router-profile-payload-too-large`);
the rejected payload is never echoed and no router is written. Issue #791: the
2 MiB cap effectively binds only direct module invocations — over HTTP,
`readBody` rejects bodies above `MAX_BODY_BYTES` (256 KiB) first, so
`bulk-router-profile-payload-too-large` can never fire through the wire. The
invariant `bulk cap >= MAX_BODY_BYTES` is intentional and locked by
`model-router/test/bulk-cap-coherence.test.mjs`.

Client contract: adopt the returned `routing`/`routers` and `revision` as the
new baseline instead of retrying with the stale `baseRevision`, and surface the
conflict to the user (since issue #703 the canvas localizes both flows via the
`revision-conflict` code: "Conflict: another window saved first." /
"Conflicto: otra ventana guardó antes.").

Routing-change history and per-router metrics (issue #786):
`persistence/history.mjs` (`createRoutingHistory`) keeps an append-only,
in-memory log of every *successful* routing change — router save/delete/undo,
routing-profile and single/bulk imports, apply, and routing save/reset/undo —
with bounded rotation: once the log exceeds `ROUTING_HISTORY_MAX` entries
(default 50) the oldest are dropped. Failed mutations are counted as metrics but
never appended. Alongside the log it counts in-memory metrics: `applyOk`,
`applyFail` and `importOk` per router plus `totals`, where `undoOk` lives only in
totals because undo has no router identity. `GET /routers/metrics` exposes the
`snapshot()` read-only as `{ history, metrics, persistence }` and deliberately requires
`X-Router-Token` — an exception to the token-free GET convention — answering
`401 { error: "missing or invalid X-Router-Token", code:
"invalid-router-token" }` without it. The reply carries `Cache-Control: no-store`
like every dynamic response. Issue #814: the per-router LRU cap
(`ROUTER_METRICS_MAX_ROUTERS`, default 200) is env-overridable via
`resolveRouterMetricsMaxRouters`; invalid values fall back to the default with
a warning. Issue #898: the log itself is now durable — `persistence/history-store.mjs`
(`createPersistentRoutingHistory`) rewrites `artifacts/routing-history.json`
atomically after every append and `restore()` re-seeds it at boot, so the
decision log survives restarts. The persisted cap is
`ROUTING_HISTORY_MAX_ENTRIES` (default 500, env-overridable, FIFO past the
cap); entries carry only `{ at, event, router }` strings, a corrupt file is
quarantined to `routing-history.json.corrupt` (#843) and the log starts empty,
and the metrics counters stay in-memory only.

Cuando un POST lleva `baseRevision` — la huella de contenido de `routing.json` /
routers (primeros 16 caracteres hex del sha256 del contenido del fichero) que el
canvas obtuvo en su último GET — el servidor la revalida antes de escribir; si no
coincide, rechaza la escritura con **412** (concurrencia optimista, issue #182).
Toda respuesta 412 lleva `Cache-Control: no-store`.

- `POST /routing`, `/reset`, `/undo` (`server/routes.mjs`): cuerpo
  `{ error: "Another write saved changes before you; reload and retry.",
  code: "revision-conflict", conflict: true, routing: <estado actual>,
  revision: <huella actual> }`. Desde
  los issues #523/#534 la comprobación y la escritura se ejecutan dentro de
  `withRoutingLock` (fichero de bloqueo atómico entre procesos), por lo que este
  veredicto es **fiable entre procesos**; #548 actualizó el mensaje y eliminó la
  antigua advertencia de «mejor esfuerzo». Desde el issue #688 el texto del
  cable es neutro y el canvas lo traduce vía el código `revision-conflict`.
- `POST /routers/*`: cuerpo `{ error: "Another write saved changes before you;
  reload and retry.", code: "revision-conflict", conflict: true,
  routers: <lista actual>, revision: <huella actual> }`. Desde el issue #703 el
  texto del cable es la misma constante neutra fija que `/routing`
  (`REVISION_CONFLICT_ERROR` en `server/http.mjs`) — nunca el mensaje crudo del
  error — y el canvas lo traduce vía el código `revision-conflict`. Desde el issue
  #823 el mutex de routers compone un fichero de bloqueo atómico entre procesos
  (`${ROUTERS_DIR}.lock`, mismo mecanismo que `withRoutingLock`), así que el
  perdedor de una carrera entre procesos espera el lock, revalida la revisión en
  el punto de commit y recibe el 412 de forma fiable: la detección entre procesos
  aquí ya no es de mejor esfuerzo.

`POST /routers/apply` también serializa (issue #637): su
leer-modificar-escribir de routing.json se ejecuta dentro del mismo lock
entre procesos `withRoutingLock` que `POST /routing`, relee el fichero tras
tomar el lock y aplica encima el parche del router (last-write-wins dentro del
lock), así un guardado concurrente nunca pierde en silencio la escritura
aplicada. Apply nunca responde **412** — su contrato es aplicar el parche; un
timeout del lock se presenta como el `ClientError` 400 curado, igual que
cualquier otro writer.

Dry-run de apply (issue #772): `GET /routers/apply-preview?name=<router>`
compone en memoria — en la lógica pura de `server/apply-preview.mjs` — el
mismo pipeline que ejecutaría `saveRouting` (`applyRouterPatch` →
`assertValidModelPins` → `mergeRouting` → `normalizeRoutingModels`) y devuelve
`{ preview, name, before, routing, diff, unresolved, matched }`: el routing
resultante y el diff por rol/router-activo que el canvas pinta en su modal de
confirmación antes de escribir. Sin `name` previsualiza el primer router del
registro; un nombre inexistente responde **404** `router-not-found` (a
diferencia del 400 del POST, aquí es una lectura) y un registro vacío un
**400** `no-routers-to-apply`. El endpoint no toma lock, no escribe snapshot ni
backup y lee el catálogo con `refresh: false`: `routing.json` nunca se toca y
el preview no perturba el estado de la extensión.

Playground de decisión (issue #896): `GET /routers/playground?prompt=<texto>[&router=<nombre>]`
simula en memoria qué elegiría un router — la lógica pura de
`routing/playground.mjs` (`simulateRouteDecision`) tokeniza el prompt, puntúa cada
ruta por keywords contra su `name`/`when`/`guidance` y reutiliza
`parseRouteDecision` para construir `{ router, route, model, effort, reason }`.
Sin `router` usa el snapshot `activeRouter` o el único router guardado (varios sin
nombre → `400` `playground-router-ambiguous`). Nunca llama a `fetchCatalog`: el
dry-run no toca providers ni `routing.json`, y el prompt se valida antes de
puntuar (vacío → `playground-empty-prompt`, contenido inseguro →
`playground-prompt-unsafe`).

Export/import de perfiles de enrutado (issue #642): `GET /routers/export`
devuelve un documento portable `{ format: "copilot-model-router-profile",
version: 1, exportedAt, routing, routers }` saneado de forma recursiva para que
ninguna clave que coincida con `token|secret|password|api[_-]?key|
authorization|credential` salga nunca de la máquina. `POST /routers/import`
valida el esquema y cada pin de modelo contra el catálogo vivo (400 con
`ClientError` curado ante cualquier dato malformado), reemplaza `routing.json`
verbatim dentro de `withRoutingLock` — honrando un `baseRevision` opcional con
**412** en conflicto — y escribe cada router detrás de un único snapshot de
undo, de modo que la importación completa se revierte en un solo
`POST /routers/undo`.

Export/import por router individual (issue #736): `GET
/routers/export-router?name=<router>` devuelve `{ format:
"copilot-model-router-router-profile", version: 1, exportedAt, router }`
construido con whitelists estrictos de campos (nivel superior, documento del
router y cada ruta), de modo que solo pueden salir de la máquina claves
documentadas — y nunca nada parecido a un secreto. `POST
/routers/import-router` valida el perfil en un orden fijo (shape → `format` →
`version` (nunca se eco) → campos desconocidos de nivel superior → claves del
documento y de las rutas → pines de modelo contra el catálogo vivo), responde
`400` con `ClientError` curado ante cualquier dato malformado
(`router-profile-invalid`, `router-profile-bad-format`,
`router-profile-bad-version`, `router-profile-missing-router`,
`router-profile-unknown-fields`, `router-not-found`, `invalid-router-name`,
`pins-unconfirmed`) y escribe el router vía `saveRouter` — honrando
`baseRevision` con **412** en conflicto y revirtiendo por la pila de undo de
routers de siempre.

Exportación/importación en lote con selección (issue #750): `GET
/routers/export-bulk?name=<router>&name=<router>` devuelve `{ format:
"copilot-model-router-bulk-router-profile", version: 1, exportedAt, routers: [...] }`
con la misma whitelist estricta y saneado de secretos que el export individual;
una selección vacía responde `400` (`bulk-router-profile-missing-routers`) y un
nombre desconocido `400` (`router-not-found`), nunca `500`. `POST
/routers/import-bulk` valida el sobre (`bulk-router-profile-invalid`,
`bulk-router-profile-bad-format`, `bulk-router-profile-bad-version` (nunca se
eco), `bulk-router-profile-unknown-fields`, `bulk-router-profile-missing-routers`)
y **cada ítem antes de escribir nada** (all-or-nothing en validación): un ítem
fallido responde `400` (`bulk-router-profile-invalid-items`) con un array `items`
por posición (`index`, `name` seguro o `null`, `ok`, código de máquina y texto
curado — nunca payloads crudos del usuario). El perfil incluye además el campo
`priority` de cada router (issue #763), de modo que el round-trip export→import
preserva el orden explícito de la lista; el import lo valida igual que
routing-core (entero seguro >= 0). Solo si todo valida, los routers se
escriben secuencialmente vía `saveRouter` (un snapshot de undo cada uno);
`baseRevision` se honra en la primera escritura, así que una base obsoleta sigue
respondiendo **412**. `routing.json` no se toca. Desde la issue #764 el import
lleva límites anti-DoS: antes de validar o escribir nada, un perfil con más
routers que `ROUTER_BULK_IMPORT_MAX_ITEMS` (200 por defecto) responde **400**
(`bulk-router-profile-too-many-items`) y un payload mayor que
`ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES` (2 MiB por defecto, medido en bytes UTF-8
del perfil recibido) responde **400** (`bulk-router-profile-payload-too-large`);
el payload rechazado nunca se ecoa y no se escribe ningún router. Issue #791: el
cap de 2 MiB solo vincula de facto las invocaciones directas del módulo — por
HTTP, `readBody` rechaza primero los cuerpos por encima de `MAX_BODY_BYTES`
(256 KiB), así que `bulk-router-profile-payload-too-large` nunca se dispara por
la red. La invariante «cap bulk >= MAX_BODY_BYTES» es intencional y la fija
`model-router/test/bulk-cap-coherence.test.mjs`.

Contrato del cliente: adoptar el `routing`/`routers` y la `revision` devueltos
como nueva base en lugar de reintentar con el `baseRevision` obsoleto, y mostrar
el conflicto al usuario (desde el issue #703 el canvas traduce ambos flujos vía
el código `revision-conflict`: «Conflicto: otra ventana guardó antes.» /
"Conflict: another window saved first.").

Historial de cambios de routing y métricas por router (issue #786):
`persistence/history.mjs` (`createRoutingHistory`) mantiene un registro
append-only en memoria de cada cambio de routing *exitoso* — guardar/eliminar/
deshacer routers, import de perfiles de enrutado y de routers (individual/bulk),
aplicar y guardar/resetear/deshacer el routing — con rotación acotada: al
superar `ROUTING_HISTORY_MAX` entradas (50 por defecto) se descartan las más
antiguas. Los cambios fallidos cuentan como métricas pero nunca se appendean.
Junto al registro cuenta métricas en memoria: `applyOk`, `applyFail` e
`importOk` por router más `totals`, donde `undoOk` vive solo en totales porque
undo no tiene identidad de router. `GET /routers/metrics` expone el `snapshot()`
de forma read-only como `{ history, metrics, persistence }` y exige deliberadamente
`X-Router-Token` — excepción a la convención de GETs sin token — respondiendo
`401 { error: "missing or invalid X-Router-Token", code: "invalid-router-token" }`
si falta. La respuesta lleva `Cache-Control: no-store` como toda respuesta
dinámica. Desde la issue #814 el cap LRU por router
(`ROUTER_METRICS_MAX_ROUTERS`, 200 por defecto) es sobrescribible por env vía
`resolveRouterMetricsMaxRouters`; los valores inválidos vuelven al default con
un aviso. Desde la issue #898 el registro en sí es duradero:
`persistence/history-store.mjs` (`createPersistentRoutingHistory`) reescribe
`artifacts/routing-history.json` de forma atómica tras cada append y
`restore()` lo re-siembra al arrancar, así que el log de decisiones sobrevive a
los reinicios. El cap persistido es `ROUTING_HISTORY_MAX_ENTRIES` (500 por
defecto, sobrescribible por env, FIFO al superarlo); las entradas llevan solo
las cadenas `{ at, event, router }`, un archivo corrupto se cuarentena en
`routing-history.json.corrupt` (#843) y el registro arranca vacío, y los
contadores de métricas siguen siendo solo de memoria.

See also: [`data-pipeline.md`](data-pipeline.md) (troubleshooting / solución de problemas).
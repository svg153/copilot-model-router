# Architecture / Arquitectura

> Bilingual reference (ES/EN) of the Model Router server architecture after the
> round-14 modular split (issue #306). Every claim cites the real source under
> `model-router/`. If the code changes, update this document to match it.
>
> Referencia bilingüe (ES/EN) de la arquitectura del servidor de Model Router
> tras la división modular de la ronda 14 (issue #306). Cada afirmación cita el
> código real bajo `model-router/`. Si cambia el código, actualiza este documento
> para que siga siendo cierto.

---

## 1. Overview / Visión general

The panel talks to an ephemeral HTTP server bound to `127.0.0.1` only. Until
round 14 the request handler lived in a single `server.mjs` (~781 lines). It is
now split into focused modules so each piece can be reasoned about and tested on
its own, and so the live-session dependencies (catalog fetch, benchmark fetch,
subagent-settings push) stay injected through one entry point instead of being
woven through the handler.

El panel habla con un servidor HTTP efímero ligado solo a `127.0.0.1`. Hasta la
ronda 14 el manejador de peticiones vivía en un único `server.mjs` (~781 líneas).
Ahora está dividido en módulos enfocados, de modo que cada pieza se pueda razonar
y probar por separado y que las dependencias de la sesión viva (obtención de
catálogo, de benchmarks y empuje de ajustes de subagente) sigan inyectadas a
través de un único punto de entrada en lugar de estar tejidas en el manejador.

```mermaid
graph TD
    EXT["extension.mjs<br/>arranca startServer(deps)"] --> SRV["server.mjs<br/>entrada: token, límites, listen"]
    SRV --> RT["server/routes.mjs<br/>despachador GET/POST"]
    SRV --> SSE["server/sse.mjs<br/>difusión + /events"]
    SRV --> PERS["server/persistence.mjs<br/>degradación post-persistencia"]
    SRV --> HTTP["server/http.mjs<br/>primitivas HTTP + saneo"]
    RT --> SSE
    RT --> HTTP
    RT --> RC["routing.mjs / renderer/index.mjs"]
    PERS --> SSE
    PERS --> RC
    SSE --> HTTP
    HTTP --> RC
```

The arrows mean "imports / depends on". The layering is strictly acyclic:
`http.mjs` depends on no other `server/*` module, `sse.mjs` and `persistence.mjs`
sit above it, `routes.mjs` composes them, and `server.mjs` wires everything and
listens. This ordering (http → sse/persistence → routes → server) guarantees no
import cycle.

Las flechas significan «importa / depende de». El estrato es estrictamente
acíclico: `http.mjs` no depende de ningún otro módulo de `server/*`, `sse.mjs` y
`persistence.mjs` se apoyan sobre él, `routes.mjs` los compone y `server.mjs` lo
conecta todo y se pone a escuchar. Este orden (http → sse/persistence → routes →
server) garantiza que no exista ciclo de importación.

---

## 2. Modules and responsibilities / Módulos y responsabilidades

### `model-router/routing-core.mjs` + `model-router/routing/` — routing core (issue #445)

- `routing-core.mjs` es una fachada que re-exporta todos los módulos de dominio
  bajo `routing/`, manteniendo los mismos 49 nombres públicos y la función
  `normalizeRouterDoc` (pintada en disco por `client-error-contract.test.mjs`).
- `routing/errors.mjs` — clase `ClientError` (30 líneas).
- `routing/constants.mjs` — constantes globales: COPILOT_HOME, PRICE_TIERS,
  EFFORT_LEVELS, MODEL_POLICIES, WORKFLOW_ROLES, BUILTIN_SUBAGENT_TYPES,
  DEFAULT_PROVIDER_LABELS, EXTERNAL_PROVIDER_* (70 líneas).
- `routing/catalog.mjs` — `buildFallbackCatalog`, `normalizeCatalog`,
  `modelsFromCatalog`, `expensiveModelIds`, `fallbackProviderLabel`, FALLBACK_MODELS (130 líneas).
- `routing/resolution.mjs` — `resolveModelId`, `normalizeRoutingModels`,
  `findInvalidModelPins`, `assertValidModelPins`, `resolveOrNull` (130 líneas).
- `routing/defaults.mjs` — `setDefaultCatalogLoader`, `defaultRoutingFor`,
  `detectedCatalog` (90 líneas).
- `routing/policy.mjs` — `activeRouterLines`, `policyProse` (90 líneas).
- `routing/merge.mjs` — `mergeRouting`, `mergeAgentEntry`, `toSubagentSettings` (110 líneas).
- `routing/routers.mjs` — `applyRouterPatch`, `parseRouting`, `routerDecidePrompt`,
  `parseRouteDecision`, `isSafeRouterName`, `ROUTER_NAME_RE` (140 líneas).
- Las rutas de importación entre módulos de dominio usan `../errors.mjs`, `../constants.mjs`,
  etc. Los consumidores externos (persistence, diagnostics, server) siguen importando
  exclusivamente de `routing-core.mjs` o `routing.mjs`; no se rompen consumidores.

### `model-router/server.mjs` — entry point / punto de entrada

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
- Imports only `./http.mjs` (never routes or persistence), so there is no cycle.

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
- Solo importa `./http.mjs` (nunca routes ni persistence), así no hay ciclo.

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

### `model-router/` — post-split module map / mapa de módulos post-split (issue #487)

The round-11 splits (issues #465, #466, #470 and the #486 rename) carved
sub-modules out of the enrichment orchestrator, the undo stack and the renderer.
Every facade re-exports the symbols its sub-modules own, so external consumers
(server, routes, persistence, goldens) keep importing from the same entry
points and nothing broke.

Las divisiones de la ronda 11 (issues #465, #466, #470 y el rename de #486)
sacaron sub-módulos del orquestador de enriquecimiento, de la pila de deshacer
y del renderer. Cada fachada reexporta los símbolos que son de sus sub-módulos,
de modo que los consumidores externos (server, routes, persistence, goldens)
siguen importando desde los mismos puntos de entrada y nada se rompió.

```
model-router/
├── server.mjs                  — entry point: token, límites, listen
├── server/
│   ├── http.mjs                — primitivas HTTP + saneo (sin dependencias server/*)
│   ├── sse.mjs                 — difusión SSE + /events
│   ├── routes.mjs              — despachador GET/POST
│   ├── persistence.mjs         — orquestación post-persistencia
│   ├── profile.mjs             — perfilado de arranque
│   └── renderer-lazy.mjs       — carga lazy del renderer
├── routing-core.mjs + routing/ — fachada de dominio + 8 sub-módulos (sección 2)
├── enrichment.mjs              — orquestador: fetch/retry, caché, constantes públicas
├── enrichment-parsers.mjs      — parsing puro: buildIndex, lookupModel, lookupBench,
│                                  readSnapshotFile, sha256Hex (issue #465)
├── enrichment-scoring.mjs      — scoring: applyEnrichment, benchmarkRows, inferVendor
│                                  (issue #465)
├── persistence/
│   ├── undo-stack.mjs          — lado lectura del undo: depth-cache, readLevels,
│   │                              re-scan acotado (issue #200, re-dividido en #466)
│   ├── undo-commands.mjs       — lado escritura: snapshot/mirror/drop/restore
│   │                              (issue #466; ciclo ESM seguro con undo-stack.mjs)
│   ├── atomic-write.mjs · paths.mjs · recovery.mjs · rename-journal.mjs ·
│   ├── router-files.mjs · routers-lock.mjs · tmp-gc.mjs
└── renderer/
    ├── index.mjs               — entrada del renderer
    ├── styles.mjs              — ensamblador: STYLES = STYLES_BASE + STYLES_MODALS
    ├── styles-constants.mjs    — STYLES_BASE: root, layout, cabecera, tablas, chips
    ├── styles-modals.mjs       — STYLES_MODALS: modales picker, cards, metros, escena,
    │                              scrollbars (issue #470; renombrado en #486 desde el
    │                              antiguo nombre «…-2» sin semántica)
    ├── client-scene.mjs        — ensamblador de CLIENT_SCENE desde los chunks
    ├── client-scene-render.mjs — helpers scenePoints() + buildScene() (issue #466)
    ├── client-routers.mjs      — ensamblador de CLIENT_ROUTERS
    ├── client-routers-core.mjs — pill de estado, bookkeeping undo, render de lista
    │                              (issue #470)
    └── body.mjs · catalog-filter.mjs · client-{actions,bench,catalog,core,guide,
        modal,routing,sse}.mjs · core-{dom,filter-ui,filtering,format,scoring,
        state}.mjs — resto de chunks del canvas
```

Two rules keep the splits honest: the goldens are byte-identical (the
assembler modules in `renderer/` concatenate the chunks back with
`join("\n")`, and `scripts/update-goldens.mjs --check` guards them in CI), and
since the #486 rename the old non-semantic `…-2` file name no longer appears
anywhere in the repository — `git grep` for it returns zero hits.

Dos reglas mantienen honestas las divisiones: los goldens son byte-idénticos
(los módulos ensambladores de `renderer/` concatenan los chunks de vuelta con
`join("\n")`, y `scripts/update-goldens.mjs --check` los custodia en CI), y
desde el rename de #486 el antiguo nombre «…-2» sin semántica ya no aparece en
ninguna parte del repositorio: `git grep` sobre él da cero resultados.

---

## 3. Server contract / Contrato del servidor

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

| Guarda | Condición | Respuesta |
| --- | --- | --- |
| Lista de `Host` | `Host` ≠ `127.0.0.1:<puerto>` | `403 { error: "unexpected Host" }` |
| Token en POST | falta o es inválido `X-Router-Token` | `403 { error: "missing or invalid X-Router-Token" }` |
| Timeout de inactividad | sin bytes durante 30 s (SSE exento) | `408 { error: REQUEST_TIMEOUT_ERROR }` |

Endpoints (from `server/routes.mjs` and `server/sse.mjs`):

| Method | Path | Success | Notable errors |
| --- | --- | --- | --- |
| GET | `/`, `/index.html` | `200` HTML (embeds `BOOT.routerToken`) | `500` generic |
| GET | `/routing` | `200 { routing, revision }` | `500` generic |
| GET | `/defaults` | `200 { routing }` | `500` generic |
| GET | `/catalog` | `200 { catalog, diagnostics }` | `500` generic |
| GET | `/data` | `200` benchmarks | `500` generic |
| GET | `/routers` | `200 { routers, revision, undos }` | `500` generic |
| GET | `/events` | `200 text/event-stream` | `403` bad token, `503` slot cap |
| GET | `/vendor/<name>.js` | `200` (cacheable) | `404` not bundled / invalid name |
| POST | `/routing`, `/reset`, `/undo` | `200 { routing, revision, applied }` | `412` conflict, `400` `ClientError`, `500` generic |
| POST | `/routers/save`, `/routers/delete`, `/routers/undo`, `/routers/apply` | `200` result | `412` conflict, `400` `ClientError`, `500` generic; unknown `/routers/*` → `404` |
| — | any other path | — | `404 { error: "not found" }` |

Error contract (issues #108/#116/#120): only curated `ClientError` messages reach
the canvas (validation → 400, revision conflict → 412 with `conflict: true` and
the current state). An unexpected failure replies with a generic 500 and the
detail goes only to the machine-local extension log. Once `routing.json` is
already written, a failure in a *post-persist* step (subagent-settings push or
SSE broadcast) degrades to a **200 carrying the fresh revision** plus a `warning`
and a stable `warningCode`, recorded in the diagnostics.

Contrato de errores (issues #108/#116/#120): al canvas solo llegan los mensajes
`ClientError` curados (validación → 400, conflicto de revisión → 412 con
`conflict: true` y el estado actual). Un fallo inesperado responde un 500 genérico
y el detalle va solo al log local de la extensión. Una vez `routing.json` ya está
escrito, un fallo en un paso *post-persistencia* (empuje de ajustes de subagente o
difusión SSE) degrada a un **200 con la revisión nueva** más un `warning` y un
`warningCode` estable, registrado en los diagnósticos.

---

## 4. Data flow / Flujo de datos

1. `extension.mjs` boots `startServer(deps)`; the server mints the token and
   listens on `127.0.0.1:<ephemeral>`.
2. The canvas loads `GET /`; `routes.mjs` renders the HTML with `BOOT.routerToken`
   embedded.
3. The renderer (`client-*.mjs`) reads state with the GETs and applies changes
   with POSTs echoing `X-Router-Token` (and `Authorization: Bearer` on the SSE
   stream, #467).
4. A mutation persists via `routing.mjs`, then `persistence.notifyAfterPersist`
   pushes subagent settings and calls `sse.broadcastRouting`, so the other open
   tabs receive an `event: routing` frame and stay in sync.

1. `extension.mjs` arranca `startServer(deps)`; el servidor cuña el token y escucha
   en `127.0.0.1:<efímero>`.
2. El canvas carga `GET /`; `routes.mjs` renderiza el HTML con `BOOT.routerToken`
   incrustado.
3. El renderer (`client-*.mjs`) lee el estado con los GET y aplica cambios con POST
   haciendo eco de `X-Router-Token` (y `Authorization: Bearer` en el stream SSE, #467).
4. Una mutación persiste vía `routing.mjs`, y después `persistence.notifyAfterPersist`
   empuja los ajustes de subagente y llama a `sse.broadcastRouting`, de modo que
   las otras pestañas abiertas reciben un frame `event: routing` y se mantienen
   sincronizadas.

---

## 5. Commands / Comandos

From the repository root (`package.json` scripts):

| Command | What it runs |
| --- | --- |
| `npm test` | `node --test model-router/test/` (unit + integration suite) |
| `npm run smoke` | `node scripts/smoke.mjs` — `node --check` over every `.mjs` |
| `npm run e2e` | `node scripts/e2e.mjs` — boots the real loopback server, full HTTP walk |
| `npm run e2e:renderer` | `node scripts/test-renderer-flows.mjs` — runs every `model-router/test/renderer-flows/*.test.mjs` with explicit paths (portable across OS/Node: #393) |
| `npm run lint` | `eslint . --max-warnings 0` |
| `npm run check:readme` | `node scripts/check-readme.mjs` — README figures vs `meta.counts` |
| `npm run check:readme:i18n` | `node scripts/check-readme-i18n.mjs` — ES/EN README parity |

Desde la raíz del repositorio (scripts de `package.json`): la tabla anterior es
idéntica en ambos idiomas: `npm test`, `npm run smoke`, `npm run e2e`,
`npm run e2e:renderer`, `npm run lint`, `npm run check:readme` y
`npm run check:readme:i18n`.

---

## 6. Troubleshooting / Solución de problemas

- **403 `unexpected Host`** — the request did not target `127.0.0.1:<boundPort>`.
  The port is ephemeral per instance; reload the canvas so the renderer uses the
  current base URL. / La petición no apuntaba a `127.0.0.1:<puerto>`. El puerto es
  efímero por instancia; recarga el canvas para que el renderer use la URL base
  actual.
- **403 `missing or invalid X-Router-Token`** — a stale token (server restarted).
  Reload the canvas to fetch a fresh `BOOT.routerToken`. / Token obsoleto (el
  servidor se reinició). Recarga el canvas para obtener un `BOOT.routerToken`
  nuevo.
- **403 on `GET /events`** — the `Authorization: Bearer` header is missing or wrong
  (issue #197; header transport since #467); it is checked before any slot is
  consumed. / Falta o es equivocado el header `Authorization: Bearer`
  (issue #197; transporte por header desde #467); se comprueba antes de consumir plaza.
- **503 `SSE connection limit reached`** — all 4 slots are busy. Close stale canvas
  tabs; the client backs off exponentially (~60 s cap) and reconnects. / Las 4
  plazas están ocupadas. Cierra pestañas del canvas obsoletas; el cliente hace
  *backoff* exponencial (tope ~60 s) y reconecta.
- **408** — the request stalled past the 30 s idle timer. Treat it as recoverable
  and retry; SSE streams are exempt by design. / La petición se estancó más allá
  del temporizador de inactividad de 30 s. Trátala como recuperable y reintenta;
  los streams SSE están exentos por diseño.
- **412 `conflict: true`** — another window saved first; adopt the server state in
  the payload instead of overwriting blind. Cross-process detection is best-effort
  (issue #182). / Otra ventana guardó primero; adopta el estado del servidor del
  payload en vez de pisar a ciegas. La detección entre procesos es de mejor
  esfuerzo (issue #182).
- **500 generic error** — an unexpected failure whose detail only reaches the
  extension log. Set `MODEL_ROUTER_DEBUG_STACK=1` to restore full stacks in the
  local log; nothing leaks to the canvas. / Un fallo inesperado cuyo detalle solo
  llega al log de la extensión. Define `MODEL_ROUTER_DEBUG_STACK=1` para restaurar
  stacks completos en el log local; nada se filtra al canvas.
- **200 with `warning`/`warningCode`** — the write landed but a post-persist step
  (subagent-settings push or SSE broadcast) degraded. The disk state is correct;
  check the diagnostics panel. / La escritura se completó pero un paso
  post-persistencia (empuje de ajustes o difusión SSE) se degradó. El estado en
  disco es correcto; revisa el panel de diagnósticos.
- **Import errors after editing `server/*`** — verify the layering: `http.mjs` must
  import nothing from the other `server/*` modules; if a cycle appears, move the
  shared primitive down into `http.mjs`. / Errores de importación tras editar
  `server/*`: verifica el estrato; `http.mjs` no debe importar de los otros módulos
  de `server/*`; si aparece un ciclo, baja la primitiva compartida a `http.mjs`.

---

## 7. Release triggers / Disparadores de release

EN: a release is published only when a push to `main` touches `model-router/**`
or `scripts/**` (issue #427 — the operational scripts are part of the product
surface), or when started manually via `workflow_dispatch`. Docs, workflows,
READMEs, `CHANGELOG.md` and `.software-factory/**` never trigger a release, and
the bot's own bump/CHANGELOG commits cannot recurse (they touch neither trigger
path and carry `[skip ci]`). Full policy: [`testing-ci.md`](testing-ci.md)
section 7.

ES: solo se publica un release cuando un push a `main` toca `model-router/**` o
`scripts/**` (issue #427 — los scripts operativos forman parte de la superficie
del producto), o cuando se arranca manualmente vía `workflow_dispatch`. Los
docs, los workflows, los README, `CHANGELOG.md` y `.software-factory/**` nunca
disparan un release, y los commits propios del bot (bump/CHANGELOG) no pueden
recursar (no tocan ningún path de disparo y llevan `[skip ci]`). Política
completa: [`testing-ci.md`](testing-ci.md) sección 7.

---

See also / Consulta también: [`token-threat-model.md`](token-threat-model.md)
(token threat model / modelo de amenaza del token) and
[`branch-protection.md`](branch-protection.md) (CI/release gates / gates de CI y
release).

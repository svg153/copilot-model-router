# Data pipeline / Pipeline de datos

> Bilingual reference (ES/EN) — enrichment, persistence, and data flow.
> Referencia bilingüe (ES/EN) — enriquecimiento, persistencia y flujo de datos.

Part of [`docs/architecture.md`](../architecture.md).

---

## Enrichment modules / Módulos de enriquecimiento (issue #465)

The round-11 splits carved sub-modules out of the enrichment orchestrator.
Every facade re-exports the symbols its sub-modules own, so external consumers
keep importing from the same entry points and nothing broke.

Las divisiones de la ronda 11 sacaron sub-módulos del orquestador de
enriquecimiento. Cada fachada reexporta los símbolos que son de sus
sub-módulos, de modo que los consumidores externos siguen importando desde
los mismos puntos de entrada y nada se rompió.

```
enrichment.mjs              — orquestador: fetch/retry, caché, constantes públicas
enrichment-parsers.mjs      — parsing puro: buildIndex, lookupModel, lookupBench,
                               readSnapshotFile, sha256Hex (issue #465)
enrichment-scoring.mjs      — scoring: applyEnrichment, benchmarkRows, inferVendor
                               (issue #465)
```

---

## Persistence modules / Módulos de persistencia

```
persistence/
├── undo-stack.mjs          — lado lectura del undo: depth-cache, readLevels,
│                              re-scan acotado (issue #200, re-dividido en #466)
├── undo-commands.mjs       — lado escritura: snapshot/mirror/drop/restore
│                              (issue #466; ciclo ESM seguro con undo-stack.mjs)
├── atomic-write.mjs · paths.mjs · recovery.mjs · rename-journal.mjs ·
├── router-files.mjs · routers-lock.mjs · tmp-gc.mjs
```

---

## Data flow / Flujo de datos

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
---

## Troubleshooting / Solución de problemas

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
  the payload instead of overwriting blind. Cross-process detection is reliable
  for both `routing.json` (#523/#534) and `routers/` (#823). / Otra ventana guardó
  primero; adopta el estado del servidor del payload en vez de pisar a ciegas. La
  detección entre procesos es fiable tanto para `routing.json` (#523/#534) como
  para `routers/` (#823).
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

## Post-split rules / Reglas post-split

Since the #486 rename the old non-semantic `…-2` file name no longer appears
anywhere in the repository — `git grep` for it returns zero hits.

Dos reglas mantienen honestas las divisiones: los goldens son byte-idénticos
(los módulos ensambladores de `renderer/` concatenan los chunks de vuelta con
`join("\n")`, y `scripts/update-goldens.mjs --check` los custodia en CI), y
desde el rename de #486 el antiguo nombre «…-2» sin semántica ya no aparece en
ninguna parte del repositorio: `git grep` sobre él da cero resultados.
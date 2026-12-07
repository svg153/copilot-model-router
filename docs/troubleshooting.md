# Troubleshooting guide / Guía de resolución de problemas

> Operations runbook for common failure modes of the model router extension.
> Each section covers what happens, how to diagnose, and how to fix — with exact commands.
>
> Manual de operaciones para los modos de fallo más frecuentes de la extensión.
> Cada sección describe qué ocurre, cómo diagnosticarlo y cómo solucionarlo, con comandos exactos.

---

## 1. 412 lock conflicts / Conflictos de lock 412

### EN

**Symptom:** POST to `/routers` returns `412 Precondition Failed` with a body like:

```json
{ "error": "Optimistic concurrency conflict — your view may be stale", "revision": "abc123" }
```

**Root cause:** The loopback server enforces optimistic concurrency on `routing.json`.
The client sends a `rev` field; when the stored revision has advanced, the server
rejects with 412. A second failure path — cross-process mutation (issue #523) — is
now protected by an atomic lock file (`routing.json.lock`), so two canvas instances
sharing the same `artifacts` directory no longer interleave their read-then-write
windows (issue #182 closing the cross-process half).

**Diagnostics:**

1. Check whether the lock file is stuck (hung writer or stale PID):

```powershell
# Windows (PowerShell) — inspect lock file next to routing.json
cat "$env:COPILOT_HOME\extensions\model-router\artifacts\routing.json.lock" 2>$null
```

2. Inspect the current routing revision (client-side):

```powershell
# Compare what the client thinks vs. what the server has
cat "$env:COPILOT_HOME\extensions\model-router\artifacts\routing.json" 2>$null | ConvertFrom-Json | Select-Object -ExpandProperty revision
```

3. Force a refresh by restarting the Copilot process so it re-fetches the latest
   revision from the loopback server.

**Resolution:**

- Normal (client stale): dismiss the toast or close and reopen the canvas; the
  canvas auto-requests a fresh `GET /routing` (revision sync) and the next POST
  will carry the new revision.
- Stuck lock: the lock uses a PID probe (`process.kill(pid, 0)`) and a TTL
  backstop (`STALE_MS = 30 000`). If the writer has truly died, the next acquirer
  reaps the lock automatically. If a POST instead returns a **400** with the
  curated message *"Otra escritura de routing.json está en curso; espera un momento y vuelve a
  intentarlo"* (`ClientError` from `routing-lock.mjs` — acquire timeout of 10 s
  and polling at 25 ms), the lock is still legitimately held. Wait and retry, or
  restart the Canvas / Copilot Desktop process.

### ES

**Síntoma:** POST a `/routers` devuelve `412 Precondition Failed` con un body como:

```json
{ "error": "Optimistic concurrency conflict — your view may be stale", "revision": "abc123" }
```

**Causa raíz:** El servidor loopback aplica control de concurrencia optimista sobre
`routing.json`. El cliente envía un campo `rev`; cuando la revisión almacenada ha
avanzado, el servidor rechaza con 412. Una segunda vía de fallo — mutación entre
procesos (issue #523) — ahora está protegida por un archivo de lock atómico
(`routing.json.lock`), así que dos instancias del Canvas que compartan el mismo
`artifacts` ya no entrelazan sus ventanas de read-then-write (issue #182 cerrando la
mitad cross-process).

**Diagnóstico:**

1. Verifica si el archivo de lock está atascado (escritor colgado o PID caducado):

```powershell
cat "$env:COPILOT_HOME\extensions\model-router\artifacts\routing.json.lock" 2>$null
```

2. Comprueba la revisión actual de routing (lado cliente):

```powershell
cat "$env:COPILOT_HOME\extensions\model-router\artifacts\routing.json" 2>$null | ConvertFrom-Json | Select-Object -ExpandProperty revision
```

3. Fuerza una actualización reiniciando el proceso de Copilot para que vuelva a
   solicitar la última revisión desde el servidor loopback.

**Resolución:**

- Normal (cliente desactualizado): cierra la toast o cierra y reabre el Canvas; el
  Canvas solicita automáticamente un `GET /routing` (sincronización de revisión) y
  el siguiente POST llevará la nueva revisión.
- Lock atascado: el lock usa una prueba de PID (`process.kill(pid, 0)`) y una
  salvaguarda TTL (`STALE_MS = 30 000`). Si el escritor ha muerto, el siguiente
  acquiridor reapa el lock automáticamente. Si un POST devuelve en cambio un **400**
  con el mensaje curado *"Otra escritura de routing.json está en curso; espera un momento y vuelve a
  intentarlo"* (`ClientError` desde `routing-lock.mjs` — timeout de adquisición de 10 s
  y polling a 25 ms), el lock aún se mantiene legítimamente. Espera y reintenta, o
  reinicia el proceso del Canvas / Copilot Desktop.

---

## 2. Startup perf-gate failures / Fallos del gate de performance de arranque

### EN

**Symptom:** CI job `startup-perf-gate` fails with a message like:

```
Perf gate exceeded: worst-of-3 cold boot = 2345 ms exceeds budget 2000 ms
```

**Root cause:** The `--gate` mode of `scripts/profile-server-startup.mjs` (issue #544)
boots the real `startServer()` in a child process once per `--runs` (default 3),
takes the worst (max) launch→listen measurement, and fails when it exceeds the
documented budget (--budget-ms, default 2000). A regression in import cost, disk I/O,
or cold-start overhead can cause the gate to fail.

**Diagnostics:**

1. Run the script in report-only mode (no gate, no failure) to inspect per-module
   import times and the overall boot profile:

   ```powershell
   npm run profile:startup:gate -- --runs 3 2>&1
   ```

   The script dynamically imports each module in an isolated `node -e` child so
   no measurement warms the cache of the next one. The import order matters: the
   first entry pays for shared `node:*` core modules (e.g. `node:crypto` via
   `http.mjs`), later ones show the marginal cost of each module.

2. In CI, check the job logs under the `startup-perf-gate` step — the full per-module
   breakdown is emitted as `stderr` from the child process.

3. Profile the end-to-end boot (listen → first request):

   ```powershell
   node scripts/profile-server-startup.mjs --runs 3
   ```

   The script throws an `ETIMEDOUT` / `CHILD_TIMEOUT_MS` guard (60 s default,
   issue #555) to avoid burning the CI job timeout on a hung boot.

**Resolution:**

- If a single module import is the regression culprit, investigate that module's
  dependencies and lazy-loading.
- If disk I/O is slow (cold cache), consider running CI on a machine with a faster
  disk or pinning the Node.js binary in the `actions/cache`.
- If the budget itself needs adjusting, see the calibration data and policy file
  in [`testing-ci.md`](testing-ci.md) section 10 (section **10** of the
  Testing & CI reference) and the gate policy test
  `model-router/test/startup-perf-gate-policy.test.mjs`.

### ES

**Síntoma:** El job de CI `startup-perf-gate` falla con un mensaje como:

```
Perf gate exceeded: worst-of-3 cold boot = 2345 ms exceeds budget 2000 ms
```

**Causa raíz:** El modo `--gate` de `scripts/profile-server-startup.mjs` (issue #544)
inicia el `startServer()` real en un proceso hijo una vez por `--runs` (por defecto 3),
toma la peor (máxima) medición de lanzamiento→escucha y falla si supera el presupuesto
documentado (--budget-ms, por defecto 2000). Una regresión en el coste de importación,
E/S de disco o overhead de arranque en frío puede causar el fallo del gate.

**Diagnóstico:**

1. Ejecuta el script en modo solo informe (sin gate, sin fallo) para inspeccionar los
   tiempos de importación por módulo y el perfil general de arranque:

   ```powershell
   npm run profile:startup:gate -- --runs 3 2>&1
   ```

   El script importa dinámicamente cada módulo en un hijo `node -e` aislado para que
   ninguna medición caliente el caché del siguiente. El orden de importación importa:
   la primera entrada paga los módulos core `node:*` compartidos (p. ej. `node:crypto`
   vía `http.mjs`), las siguientes muestran el coste marginal de cada módulo.

2. En CI, revisa los logs del job bajo el paso `startup-perf-gate` — el desglose
   completo por módulo se emite como `stderr` del proceso hijo.

3. Perfila el arranque end-to-end (escucha → primera petición):

   ```powershell
   node scripts/profile-server-startup.mjs --runs 3
   ```

   El script lanza un guard `ETIMEDOUT` / `CHILD_TIMEOUT_MS` (60 s por defecto,
   issue #555) para evitar consumir el timeout del job de CI en un arranque colgado.

**Resolución:**

- Si una importación de módulo es la culpable, investiga las dependencias y la
  carga diferida de ese módulo.
- Si la E/S de disco es lenta (caché fría), considera ejecutar el CI en una máquina
  con disco más rápido o fija la versión de Node.js en el `actions/cache`.
- Si el presupuesto necesita ajustarse, consulta los datos de calibración y el fichero
  de política en [`testing-ci.md`](testing-ci.md) sección 10 (sección 10
  de la referencia de Testing & CI) y la prueba de política del gate
  `model-router/test/startup-perf-gate-policy.test.mjs`.

---

## 3. npm audit retry in CI / Reintento de npm audit en CI

### EN

**Symptom:** The `npm audit supply-chain gate` step in CI fails with `npm audit
failed on attempt N — giving up`, or it succeeds after retries.

**Root cause:** The audit gate in `.github/workflows/test.yml` (issues #542 / #556)
runs a bash retry loop that tolerates npm registry network flakes (DNS timeout,
503). It retries up to 3 times with 10 s back-off between attempts. However, if the
audit output contains the word `"vulnerabilities"` the job fails immediately —
vulnerability reports are **not** retried (only network errors are).

**How it works (bash retry loop, `.github/workflows/test.yml`):**

```bash
for attempt in 1 2 3; do
  audit_output="$(npm run audit 2>&1)" || exit_code=$?
  if [ "$exit_code" -eq 0 ]; then exit 0; fi
  if echo "$audit_output" | grep -qi "vulnerabilities"; then
    # Genuine finding — fail immediately (not a network flake).
    exit "$exit_code"
  fi
  if [ "$attempt" -eq 3 ]; then echo "giving up"; exit "$exit_code"; fi
  echo "Retrying in 10s ..."
  sleep 10
done
```

**Diagnosing failures locally:**

```powershell
# 1. Run audit manually to reproduce
npm run audit

# 2. If it fails with a network error (no "vulnerabilities" word), simulate the CI
#    retry loop:
for /l %i in (1,1,3) do ( npm run audit 2>nul && echo "Success on attempt %i" && break; timeout /t 10 /nobreak 2>nul ) 2>nul
```

On Windows PowerShell:

```powershell
# PowerShell equivalent of the CI retry loop:
$exit_code = 1
for ($i = 1; $i -le 3; $i++) {
    Write-Host "=== Attempt $i/3: npm run audit ==="
    $audit_output = npm run audit 2>&1; $exit_code = $LASTEXITCODE
    if ($exit_code -eq 0) { Write-Host "npm audit passed on attempt $i."; break }
    if ($audit_output -match "vulnerabilities") { Write-Host "Real vulnerability found — not a network flake."; exit $exit_code }
    if ($i -eq 3) { Write-Host "npm audit failed on attempt $i - giving up."; exit $exit_code }
    Write-Host "npm audit failed (exit $exit_code) - likely network issue. Retrying in 10s ..."
    Start-Sleep -Seconds 10
}
```

**Resolution:**

- If it's a network flake: re-run locally or in CI; the retry loop handles it.
- If real vulnerabilities are reported: fix the offending dependency (or add an
  `npm audit --audit-level=high` exclude if it's a false-positive).

### ES

**Síntoma:** El paso `npm audit supply-chain gate` de CI falla con `npm audit
failed on attempt N — giving up`, o se resuelve tras reintentos.

**Causa raíz:** El gate de audit en `.github/workflows/test.yml` (issues #542 / #556)
ejecuta un bucle de reintento en bash que tolera problemas de red del registro npm
(DNS timeout, 503). Reintenta hasta 3 veces con 10 s de back-off entre intentos. Sin
embargo, si la salida del audit contiene la palabra `"vulnerabilities"` el job falla
inmediatamente: los informes de vulnerabilidad **no** se reintentan (solo se reintenta
el error de red).

**Cómo funciona (bucle de reintento, `.github/workflows/test.yml`):**

El gate itera hasta 3 intentos; si `npm run audit` termina con código 0, el paso
pasa. Si la salida contiene la palabra `"vulnerabilities"`, se asume un hallazgo
genuino y el job falla de inmediato (sin reintentos). En cualquier otro fallo (típicamente
DNS timeout o 503 del registro), espera 10 s y reintenta; si el tercer intento también
falla sin `"vulnerabilities"`, el job se rinde con `giving up` y el código de error.

**Diagnóstico local:**

```powershell
# 1. Ejecuta audit manualmente para reproducir
npm run audit

# 2. Si falla con error de red (sin palabra "vulnerabilities"), simula el bucle de
#    reintento de CI (equivalente PowerShell):
$exit_code = 1
for ($i = 1; $i -le 3; $i++) {
    Write-Host "=== Attempt $i/3: npm run audit ==="
    $audit_output = npm run audit 2>&1; $exit_code = $LASTEXITCODE
    if ($audit_output -match "vulnerabilities") { Write-Host "Vulnerabilidad real — no es un problema de red."; exit $exit_code }
    if ($i -eq 3) { Write-Host "Fallo en intento $i — se abandona."; exit $exit_code }
    Write-Host "Probablemente error de red. Reintento en 10s ..."
    Start-Sleep -Seconds 10
}
```

**Resolución:**

- Si es un problema de red: reintenta localmente o en CI; el bucle lo maneja.
- Si se detectan vulnerabilidades reales: corrige la dependencia afectada (o añade
  una exclusión `npm audit --audit-level=high` si es un falso positivo).

---

## 4. SSE connection debugging / Depuración de conexiones SSE

### EN

**Symptom:** The canvas shows a stale/blank model view, or the model selector refuses
to update. SSE is the push transport for routing changes — if the SSE stream is
down, the canvas does not receive updates from the loopback server.

**Relevant code:** `model-router/server/sse.mjs` (server side), `model-router/renderer/client-sse.mjs` (client side).

**Known failure modes:**

| Mode | Cause | Fix |
|---|---|---|
| 503 — connection limit | `SSE_MAX_CONNECTIONS` is 4 (default). A 5th token-authenticated request gets `503 Service Unavailable`. See issue #163. | Close unused tabs or windows holding SSE connections. The limit is a hard cap per-instance. |
| 403 — missing/invalid token | Per-instance token mismatch. The server mints a fresh `randomBytes(16)` hex token at every boot (see `server.mjs:115`). If the canvas was opened before a restart, its cached token no longer matches. | Restart the canvas or the Copilot Desktop process so it reads the new connection URL (with the new token). |
| Stale heartbeat | Heartbeat is every `SSE_HEARTBEAT_MS = 20 000` ms (issue #163). If the socket is dead but not yet detected by the client, the canvas may appear stuck. | Force a canvas refresh; the heartbeat `clearInterval` in `dropClient()` (issue #360, idempotent) cleans up on the server. |
| Broken pipe / write failure | Writing to a socket that died mid-broadcast crashes the broadcast loop (issue #127). The server drops the broken client and keeps pushing to the rest. | This is handled automatically — no user action needed. If you see persistent 503s, one of the 4 slots is in a broken state; restart the server. |

**Diagnosing locally:**

1. Check the loopback server URL (the extension prints it on boot). Open the
   `/events` stream with the per-instance token in the `Authorization` header —
   the legacy `?token=` query param is **deliberately not read** (issue #467: the
   secret must stay out of URLs), so a token-less `EventSource` gets 403:

   ```powershell
   curl -H "Authorization: Bearer YOUR_TOKEN" http://127.0.0.1:PORT/events -N
   ```

   Press Ctrl+C to stop. A successful open prints `retry: 3000` and `: connected`;
   comment frames (`: ping`) arrive every 20 s.

2. Count active SSE connections:

   ```powershell
   # In a second terminal, query the server for its connection count via
   # the /routing endpoint (which includes client metadata if you add a debug flag).
   # The server does not expose a metrics endpoint natively — check the logs.
   ```

3. Force a client-side backoff reset: close the canvas and reopen it. The client-side
   exponential backoff (issue #177) is `1 s → 2 s → 4 s → …` with a cap of ~60 s,
   reset on a successful open. The 503 reply is a plain `text/plain` body (not an
   SSE stream), so the EventSource goes CLOSED per the spec and the client owns the
   retry backoff.

4. Check that the token matches: the SSE stream and the POST mutations share the
   same per-instance token (the `X-Router-Token` header for POST requests, the
   `Authorization: Bearer` header for SSE). If the tokens differ, the server
   replies 403 before occupying an SSE slot (issue #197/#467).

### ES

**Síntoma:** El Canvas muestra una vista de modelo desactualizada o en blanco, o el
selector de modelos se niega a actualizarse. SSE es el transporte push para los
cambios de enrutado: si el stream SSE está caído, el Canvas no recibe las actualizaciones.

**Código relevante:** `model-router/server/sse.mjs` (servidor), `model-router/renderer/client-sse.mjs` (cliente).

**Modos de fallo conocidos:**

| Modo | Causa | Solución |
|---|---|---|
| 503 — límite de conexiones | `SSE_MAX_CONNECTIONS` es 4 (por defecto). La 5ª solicitud autenticada obtiene `503 Service Unavailable`. Ver issue #163. | Cierra pestañas o ventanas que no uses y mantengan conexiones SSE. El límite es una cap por instancia. |
| 403 — token ausente o inválido | Diferencia de tokens por instancia. El servidor genera un nuevo `randomBytes(16)` hex en cada arranque (ver `server.mjs:115`). Si el Canvas se abrió antes de un reinicio, su token en caché ya no coincide. | Reinicia el Canvas o Copilot Desktop para que lea la nueva URL de conexión (con el nuevo token). |
| Corazón muerto | El heartbeat es cada `SSE_HEARTBEAT_MS = 20 000` ms (issue #163). Si el socket está muerto pero no detectado por el cliente, el Canvas puede parecer congelado. | Actualiza forzosamente el Canvas; el `clearInterval` en `dropClient()` (issue #360, idempotente) limpia en el servidor. |
| Broken pipe / fallo de escritura | Escribir a un socket muerto interrumpe el bucle de broadcast (issue #127). El servidor elimina el cliente roto y sigue enviando al resto. | Se maneja automáticamente — no se requiere acción del usuario. Si ves 503s persistentes, una de las 4 ranuras está en estado roto; reinicia el servidor. |

**Diagnóstico local:**

1. Comprueba la URL del servidor loopback (la extensión la imprime al arrancar).
   Abre el stream `/events` con el token por instancia en la cabecera `Authorization`;
   el antiguo parámetro `?token=` en la query **se ignora deliberadamente** (issue
   #467: el secreto debe salir de las URLs), así que un `EventSource` sin token
   recibe 403:

   ```powershell
   curl -H "Authorization: Bearer YOUR_TOKEN" http://127.0.0.1:PORT/events -N
   ```

   Pulsa Ctrl+C para detenerlo. Una apertura correcta imprime `retry: 3000` y
   `: connected`; los frames de comentario (`: ping`) llegan cada 20 s.

2. Cuenta las conexiones SSE activas:

   ```powershell
   # En otro terminal, consulta el servidor por su contador de conexiones a través
   # del endpoint /routing (que incluye metadatos de cliente si añades un flag de debug).
   # El servidor no expone un endpoint de métricas nativamente — revisa los logs.
   ```

3. Reinicia el backoff del lado cliente: cierra el Canvas y vuélvelo a abrir. El backoff
   exponencial del cliente (issue #177) es `1 s → 2 s → 4 s → …` con un tope de ~60 s,
   se reinicia en una apertura exitosa. La respuesta 503 es un `text/plain` (no un
   stream SSE), así que el EventSource queda CLOSED según el spec y el cliente
   maneja el reintento.

4. Verifica que el token coincide: el stream SSE y las mutaciones POST comparten el
   mismo token por instancia (cabecera `X-Router-Token` para POST, cabecera
   `Authorization: Bearer` para SSE). Si los tokens difieren, el servidor devuelve
   403 antes de ocupar una ranura SSE (issue #197/#467).

---

## 5. Additional common issues / Otros problemas comunes

### EN

**`routing.json` is empty or missing after a crash:** The servers reconcile on boot
(issue #178). On every boot, `startServer()` awaits `reconcileRouters()` which runs
`finaliseRenameJournal()` for every pending journal, GCs orphaned temporaries
(both in `artifacts/` and `routers/`), and invalidates the undo-depth cache
(issue #196). If the file is genuinely missing (e.g., a stale `routing.json.bak`
left behind by issue #200), restore from the `.bak` or re-initialise with the
default routing profile.

**`routers/` directory is inconsistent (missing/extra router files):** The `routers-lock.mjs`
module serialises mutations within a single process (promise-chain mutex), and the
`routing-lock.mjs` serialises across processes. If a process died mid-rename,
`reconcileRouters()` runs `finaliseRenameJournal()` to complete every interrupted rename.

**Undo stack is unexpectedly empty:** The undo depth cache is invalidated every time
`reconcileRouters()` runs (a rename may have moved files outside the undo directory,
issue #196). Restarting the server restores the correct depth on the next read.

### ES

**`routing.json` está vacía o falta tras un crash:** El servidor hace reconciliación
al arrancar (issue #178). En cada arranque, `startServer()` espera
`reconcileRouters()` que ejecuta `finaliseRenameJournal()` para cada journal pendiente,
GC temporales huérfanos (en `artifacts/` y `routers/`) e invalida la caché de profundidad
undo (issue #196). Si el fichero falta realmente (p. ej., un `routing.json.bak` dejado
por la issue #200), restaura desde el `.bak` o reinicializa con el perfil de enrutado
por defecto.

**Directorio `routers/` inconsistente (ficheros de router faltantes o sobrantes):** El
módulo `routers-lock.mjs` serializa mutaciones dentro de un mismo proceso (mutex
promise-chain), y `routing-lock.mjs` serializa entre procesos. Si un proceso murió
durante un rename, `reconcileRouters()` ejecuta `finaliseRenameJournal()` para completar
todos los renames interrumpidos.

**Pila de deshacer vacía inesperadamente:** La caché de profundidad undo se invalida
cada vez que se ejecuta `reconcileRouters()` (un rename puede haber movido ficheros
fuera del directorio undo, issue #196). Reiniciar el servidor restaura la profundidad
correcta en la siguiente lectura.

---

*Documented against v1.0.169. See [`testing-ci.md`](testing-ci.md) for CI gate thresholds and calibration data.*

> Documentada para v1.0.169. Consulta [`testing-ci.md`](testing-ci.md) para los umbrales de los gates de CI y los datos de calibración.
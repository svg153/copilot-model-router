# Testing and CI gates / Pruebas y gates de CI

> Bilingual reference (ES/EN) split out of the README by issue #337.
> The commands every change must pass locally and in CI: the routing regression suite, the lint gate, the golden-file pins, the HTTP end-to-end runs and the README figure checks.
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337.
> Los comandos que todo cambio debe pasar en local y en CI: la suite de regresión de enrutado, el gate de lint, los pines dorados, las tandas e2e por HTTP y las comprobaciones de cifras del README.

---

## 1. Commands / Comandos

The routing regression tests run with `npm test`, which delegates to
`node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"` (the
quoted glob; see `package.json`). The quoted glob matters: Node 22 runners
treat a bare directory as a single file and fail with "Cannot find module"
(issue #734), while newer Node versions mask it locally. The wrapper
`scripts/run-tests.mjs` sets `NODE_ENV=test` before spawning the test process
— required by the double-gated fs-injection and fsync seams (issue #462,
section 1b below).
The isolation check runs with `npm run test:isolated`
(`scripts/run-tests-isolated.mjs`, issue #519): it walks the same
`model-router/test/` tree and runs every `*.test.mjs` file in its own Node
process (`node --test <file>` with `NODE_ENV=test`, sequentially), failing
with a per-file summary if any file does not pass on its own — catching
cross-test pollution (shared globals, ENV mutation, execution-order
dependence) that a single shared-process run can hide. It is an on-demand
diagnostic, not a CI gate; `--fail-fast` stops at the first failure.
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

Tests that depend on real timers (timeouts, idleness, drips, debounce) must
follow the timing-budget policy in section 6.

Beyond the unit suite, `npm run e2e` boots the **real** loopback server on an
ephemeral `127.0.0.1` port with a throwaway `COPILOT_HOME` and drives the full
flows over HTTP: router save, config save, router apply (model pins), undo, the
412 optimistic-concurrency conflict, the 400 ClientError contract, the token
guard (`403` without `X-Router-Token`, and — since #197, header transport since
#467 — `403` on `GET /events` without a valid `Authorization: Bearer` header)
whose anonymous requests also never consume an SSE slot), a sanitized `GET /catalog`, and the
canvas HTML (`BOOT.routerToken` plus all ten `client-*.mjs` modules embedded).
It prints `ok N/N` and exits non-zero on any failure, never touches your real
files, and never logs the token. Teardown is best-effort: closing the server and
removing the temp home retry, then warn — a locked directory (Windows `EBUSY`)
can no longer turn a passing run red. `node scripts/smoke.mjs` (`npm run smoke`)
is only a syntax check — this e2e run is the functional gate. The run carries a wall-clock budget guard (issue #584, default 8 min): on exceed it aborts with exit 1 instead of burning the CI job timeout; override it with the `E2E_TIMEOUT_MS` environment variable in ms (invalid values fall back to the default) — see [`configuration.md`](configuration.md).

Since issue #430 the suite is split by domain under `scripts/e2e/` while
`scripts/e2e.mjs` stays the entry orchestrator, so `npm run e2e` keeps the same
interface and the same asserts: `helpers.mjs` (shared fixtures + HTTP harness),
`basics.mjs` (flow 1), `routers.mjs` (flows 2-4), `conflicts.mjs` (flows 5 + 9),
`sse.mjs` (flow 6), `canvas.mjs` (flow 7), `persistence.mjs` (flow 8),
`catalog.mjs` (flow 10) and `subagent.mjs` (flow 11). Each module exports
`run(ctx)` and the orchestrator dispatches the flows in their original order.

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

`npm run e2e:errors` (issue #668, `scripts/e2e-errors.mjs`) is the dedicated
error-path companion: it boots the same real loopback server over a throwaway
`COPILOT_HOME` and drives the five failure flows a canvas user can hit — a
stale `baseRevision` refused with 412 + `conflict:true` (router save and
routing save), `/routers/apply` followed by `POST /undo` restoring the exact
pre-apply routing, a catalog outage degrading without crashing (sanitized 500
plus a surviving server, and pins kept verbatim against an empty catalog),
concurrent applies serializing under the cross-process lock with no lost
update, and — since issue #689 — a `/routers/import` whose SECOND router write
fails under a deterministic fs-injection (the double-gated `#180/#198/#462`
seam): the sanitized generic 500 reaches the client, and the in-lock rollback
(`#663`/`#687`) restores `routing.json` byte-for-byte and removes the router
written before the failure, so the two stores are never left partitioned. It
prints `ok 5/5` and exits non-zero on any failure. Assertions are
status-code and behavior based, never matched against message text, so the
error contract can move to stable codes without breaking the suite. Like the
main suite it honors the `E2E_TIMEOUT_MS` wall-clock budget (default 3 min
here) and never logs the token.

`npm run e2e:all` runs the full e2e suite in one command — `npm run smoke &&
npm run e2e && npm run e2e:errors && npm run e2e:renderer`, fail-fast in that
order — for nightly checks or a manual pre-merge pass. It adds no logic of its
own: it reuses the existing `smoke`, `e2e`, `e2e:errors` and `e2e:renderer`
scripts. Since issue #803 the suite also carries flow 26
(`scripts/e2e/metrics-history.mjs`): the real-HTTP coverage of
`GET /routers/metrics` — the 401 token guard and `no-store` on every reply,
coherent `applyOk`/`importOk`/`undoOk` counters after landed mutations
(per-router buckets summing to the totals), and the append-only history
rotating down to the 50-entry bound once more than 50 entries land. Since
issue #822 it also carries flow 27 (`scripts/e2e/metrics-lru.mjs`): the
real-HTTP coverage of the least-recently-used cap on the per-router metrics
map — with `ROUTER_METRICS_MAX_ROUTERS=3`, landing 4 routers via the bulk API
leaves only the newest 3 buckets in `GET /routers/metrics`, an evicted router
reappears on re-import, and touching a bucket refreshes its recency so the
stalest one is evicted (LRU, not FIFO). Since issue #839 it carries 30 flows
in total: flows 28-30 (`scripts/e2e/streaming.mjs`) cover the SSE lifecycle
over real HTTP — connect with the Bearer token, retry/connected frames,
heartbeat comment frames, a `routing` broadcast triggered by a real save, and
a clean disconnect that frees the SSE slot and clears the heartbeat timer —
plus the `GET /catalog` wire shape with `Cache-Control: no-store`, and the
single-flight coalescing of `/catalog?refresh=1` (N concurrent requests -> one
upstream download, every caller receives the same snapshot, and a fresh read
runs its own flight).

`npm run e2e:bulk` (issue #802, `scripts/e2e-bulk.mjs`) is the bulk-only
companion: it runs the two bulk flows — the #750 export/import round-trip and
the #802 full HTTP lifecycle — against a real loopback server over a throwaway
`COPILOT_HOME`. The lifecycle flow walks bulk create and in-place update via
`POST /routers/import-bulk`, `apply` + `undo` landing a catalog-validated pin,
`delete` + `routers/undo`, the item cap (`ROUTER_BULK_IMPORT_MAX_ITEMS`,
resolved per request) answering a curated 400 `bulk-router-profile-too-many-
items`, an oversized body above `MAX_BODY_BYTES` failing as a client error
(never a 500), and the POST rate limiter answering a sanitized 429 +
`Retry-After` + `no-store` on a throwaway server with a budget of one. Both
flows also run inside the main `e2e` suite (flows 23 and 25), so `e2e:all`
already covers them; `e2e:bulk` is the fast standalone pass. It prints
`e2e:bulk: ok 2/2` and never logs the token.

ES: la suite de regresión de enrutado se lanza con `npm test` (`node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"`, el glob citado; ver `package.json`). El glob citado importa: los runners con Node 22 tratan un directorio pelón como un único fichero y fallan con "Cannot find module" (issue #734), mientras que las versiones nuevas de Node lo enmascaran en local. El wrapper `scripts/run-tests.mjs` fija `NODE_ENV=test` antes de lanzar el proceso de tests — requerido por los seams de inyección FS y fsync con doble gate (issue #462, más abajo en esta sección). La comprobación de aislamiento se lanza con `npm run test:isolated` (`scripts/run-tests-isolated.mjs`, issue #519): recorre el mismo árbol `model-router/test/` y ejecuta cada fichero `*.test.mjs` en su propio proceso Node (`node --test <fichero>` con `NODE_ENV=test`, secuencialmente), fallando con un resumen por fichero si alguno no pasa por sí solo — para detectar contaminación entre tests (estado global compartido, mutación de ENV, dependencia del orden de ejecución) que una corrida en un único proceso compartido puede ocultar. Es un diagnóstico bajo demanda, no un gate de CI; `--fail-fast` detiene la corrida en el primer fallo. El análisis estático va con `npm run lint` (`eslint . --max-warnings 0`, issue #199): un juego de reglas de solo corrección — las recomendadas de JavaScript sin formato, enumeradas en `eslint.config.mjs` — sobre los `.mjs`/`.js` propios del repo, excluyendo `node_modules/`, `model-router/data/`, `model-router/vendor/`, los pines `__golden__/` generados y los fixtures del renderer. Un job `lint` en `.github/workflows/test.yml` lo aplica a cada PR. No hay formador a propósito: `npm run lint` nunca se queja del estilo.

Tras un cambio intencional y revisado del renderer, los pines dorados se regeneran con `npm run goldens:update -- --yes` (`scripts/update-goldens.mjs`, issue #261). Cada módulo `renderer/client-*.mjs` tiene su propio pin `__golden__/client-*.js`, y la suite falla si se añade un módulo cliente sin pin o si `update-goldens.mjs` deja de regenerarlo. Reescribir un golden es siempre un acto deliberado: sin `--yes` (o `UPDATE_GOLDENS=1`) el script sale con 1 y no escribe nada, `npm run goldens:check` solo informa de la deriva, y `.github/workflows/test.yml` ejecuta esa comprobación — así que un `npm test` a secas sigue fallando ante la deriva en lugar de curarla. `npm run regen-golden` sobrevive solo como alias deprecado que reenvía al mismo script con guardas. El flujo completo de ficheros dorados — comandos, gate de CI y pasos de regeneración — vive en [`golden-files.md`](golden-files.md).

Los tests que dependen de timers reales (timeouts, inactividad, drips, debounce) deben seguir la política de presupuestos de timing de la sección 6.

Además de la suite unitaria, `npm run e2e` arranca el **servidor real** en un puerto efímero `127.0.0.1` con un `COPILOT_HOME` desechable y recorre los flujos completos por HTTP: guardado de router, guardado de configuración, aplicar router (fijación de modelos), deshacer, el conflicto 412 de concurrencia optimista, el contrato 400 de `ClientError`, el guardián de token (`403` sin `X-Router-Token` y — desde #197, con transporte por header desde #467 — `403` en `GET /events` sin un header `Authorization: Bearer` válido, cuyas peticiones anónimas tampoco consumen plaza SSE), un `GET /catalog` saneado y el HTML del canvas (`BOOT.routerToken` más los diez módulos `client-*.mjs` incrustados). Imprime `ok N/N` y sale con código distinto de cero si algo falla, nunca toca tus archivos reales y nunca registra el token. La limpieza es de lo mejor posible: cerrar el servidor y borrar el home temporal reintentan y avisan, sin fallar; un directorio bloqueado (`EBUSY` en Windows) ya no puede poner roja una tanda que pasa. `node scripts/smoke.mjs` (`npm run smoke`) solo comprueba sintaxis — esta tanda e2e es el gate funcional. La corrida lleva un guardián de presupuesto de tiempo real (issue #584, 8 min por defecto): al superarlo aborta con exit 1 en vez de consumir el timeout del job de CI; se ajusta con la variable de entorno `E2E_TIMEOUT_MS` en ms (los valores inválidos vuelven al default) — ver [`configuration.md`](configuration.md).

Desde la issue #430 la suite se divide por dominio bajo `scripts/e2e/` y
`scripts/e2e.mjs` queda como orquestador de entrada, de modo que `npm run e2e`
mantiene la misma interfaz y los mismos asserts: `helpers.mjs` (fixtures
compartidos + harness HTTP), `basics.mjs` (flujo 1), `routers.mjs` (flujos 2-4),
`conflicts.mjs` (flujos 5 + 9), `sse.mjs` (flujo 6), `canvas.mjs` (flujo 7),
`persistence.mjs` (flujo 8), `catalog.mjs` (flujo 10) y `subagent.mjs` (flujo
11). Cada módulo exporta `run(ctx)` y el orquestador despacha los flujos en su
orden original.

`npm run e2e:renderer` añade la mitad cliente del bucle: `CLIENT_ROUTERS` se monta en un sandbox `vm` (los mismos globals que ofrece el canvas) y se maneja contra el mismo servidor loopback real. Diez flujos: deshacer sin instantánea previa (400 + razón del servidor), guardar un router nuevo (resincronización de lista y revisión, `originalName` omitido), renombrar mediante guardado (`originalName` enviado y fichero del router viejo jubilado, #146), deshacer de ese renombrado, el marcador de deshacer siguiendo la pila de instantáneas hasta agotarse (#166), borrar, un borrado 412 que adopta la carga de conflicto del servidor, aplicar (ajustes de rol actualizados, `routersRevision` intacta según #102), un aplicar degradado (200 + aviso mostrado como `warn`, #120) y aplicar con cambios sin guardar abriendo el modal de confirmación (#119). Seis más montan `CLIENT_CORE` + `CLIENT_ACTIONS` (#165): guardar configuración (estado, revisión, disco y barra de deshacer sincronizados), un 412 al guardar que adopta la carga del servidor y deja al modal de conflicto descartar cambios locales, el cambio de idioma de la UI (`UI_LANG`, `mr-lang`, texto dinámico traducido), restaurar valores de fábrica (modal de revisión, escritura solo al confirmar, `baseRevision` protegida según #102), refresco de catálogo/datos (fallback contra directo) y un guardado degradado seguido de un deshacer en inglés (#120 + #142).

`npm run e2e:errors` (issue #668, `scripts/e2e-errors.mjs`) es el companion
dedicado de rutas de error: arranca el mismo servidor loopback real sobre un
`COPILOT_HOME` desechable y recorre los cinco flujos de fallo que puede tocar
a un usuario del canvas — un `baseRevision` obsoleto rechazado con 412 +
`conflict:true` (guardado de router y de routing), `/routers/apply` seguido de
`POST /undo` restaurando el routing exacto previo al aplicar, una caída de
catálogo que degrada sin crashear (500 saneado más servidor vivo, y pines
conservados tal cual ante un catálogo vacío), applies concurrentes serializados
bajo el lock entre procesos sin escritura perdida y — desde la issue #689 — un
`/routers/import` cuyo SEGUNDO write de router falla bajo una inyección FS
determinista (el seam de doble gate `#180/#198/#462`): el cliente recibe el 500
genérico saneado y el rollback dentro del lock (`#663`/`#687`) restaura
`routing.json` byte a byte y elimina el router escrito antes del fallo, de modo
que los dos stores nunca quedan particionados. Imprime `ok 5/5` y sale con
código distinto de cero si algo falla. Los asserts se basan en status codes y
comportamiento, nunca en el texto de los mensajes, de modo que el contrato de
errores puede evolucionar hacia codes estables sin romper la suite. Como la
suite principal, honra el presupuesto de tiempo real `E2E_TIMEOUT_MS` (3 min por
defecto aquí) y nunca registra el token.

`npm run e2e:all` ejecuta la suite e2e completa en un solo comando — `npm run
smoke && npm run e2e && npm run e2e:errors && npm run e2e:renderer`, con fallo
rápido en ese orden — para las comprobaciones nocturnas o un pase manual
pre-merge. No añade lógica propia: reutiliza los scripts existentes `smoke`,
`e2e`, `e2e:errors` y `e2e:renderer`. Desde la issue #803 la suite incluye
también el flow 26 (`scripts/e2e/metrics-history.mjs`): la cobertura HTTP real
de `GET /routers/metrics` — el guard de token con 401 y `no-store` en todas las
respuestas, contadores `applyOk`/`importOk`/`undoOk` coherentes tras mutaciones
landed (los buckets por router suman los totales) y la rotación del historial
append-only hasta el límite de 50 entradas cuando se superan las 50. Desde la
issue #822 incluye además el flow 27 (`scripts/e2e/metrics-lru.mjs`): la
cobertura HTTP real del límite least-recently-used del map por router — con
`ROUTER_METRICS_MAX_ROUTERS=3`, aterrizar 4 routers vía la bulk API deja solo
los 3 buckets más recientes en `GET /routers/metrics`, un router evictado
reaparece al re-importarse, y tocar un bucket refresca su recencia para que se
evicte el más anticuado (LRU, no FIFO). Desde la issue #839 la suite suma 30
flujos en total: los flujos 28-30 (`scripts/e2e/streaming.mjs`) cubren el
ciclo SSE por HTTP real — connect con el token Bearer, frames retry/connected,
frames de heartbeat en comentarios, un broadcast `routing` disparado por un
guardado real y un cierre limpio que libera la plaza SSE y limpia el timer del
heartbeat — además de la forma del payload de `GET /catalog` con
`Cache-Control: no-store`, y la coalescencia single-flight de
`/catalog?refresh=1` (N peticiones concurrentes -> una descarga upstream, todos
los llamantes reciben el mismo snapshot y una lectura fresh corre su propio
vuelo).

`npm run e2e:bulk` (issue #802, `scripts/e2e-bulk.mjs`) es el companion
exclusivo de bulk: ejecuta los dos flujos bulk — el round-trip de
export/import de #750 y el ciclo de vida HTTP completo de #802 — contra un
servidor loopback real sobre un `COPILOT_HOME` desechable. El flujo de ciclo
de vida recorre el crear y actualizar in-place vía `POST /routers/import-bulk`,
el `apply` + `undo` que asienta un pin validado por el catálogo, `delete` +
`routers/undo`, el cap de ítems (`ROUTER_BULK_IMPORT_MAX_ITEMS`, resuelto por
request) respondiendo un 400 curated `bulk-router-profile-too-many-items`, un
body sobredimensionado por encima de `MAX_BODY_BYTES` fallando como error de
cliente (nunca un 500), y el rate limiter de POST respondiendo un 429 saneado
+ `Retry-After` + `no-store` en un servidor desechable con presupuesto de uno.
Ambos flujos también corren dentro de la suite principal `e2e` (flows 23 y 25),
así que `e2e:all` ya los cubre; `e2e:bulk` es el pase standalone rápido.
Imprime `e2e:bulk: ok 2/2` y nunca registra el token.

### Test seams and the double gate (issue #462)

EN: The fault-injection seam (`COPILOT_ROUTER_FS_INJECTION=1`) and the fsync
seam (`COPILOT_ROUTER_FSYNC=1`) in `model-router/persistence/atomic-write.mjs`
are gated behind **two** conditions: (1) the explicit env flag
(`COPILOT_ROUTER_FS_INJECTION === "1"` or `COPILOT_ROUTER_FSYNC === "1"`), and
(2) `NODE_ENV === "test"`. Both must be true for the seam to activate. In a
production runtime `NODE_ENV` is never `"test"`, so a user who accidentally sets
the env var in their shell cannot arm a fault or change the write path. The
`npm test` script sets `NODE_ENV=test` via `scripts/run-tests.mjs`
(cross-platform, zero dependencies), so the test suites that rely on the seam
continue to work. The source-level guards in
`model-router/test/atomic-write.test.mjs` pin the double gate so a future
refactor cannot silently drop either condition.

ES: El seam de inyección de fallos (`COPILOT_ROUTER_FS_INJECTION=1`) y el seam
de fsync (`COPILOT_ROUTER_FSYNC=1`) en `model-router/persistence/atomic-write.mjs`
están gateados tras **dos** condiciones: (1) la env flag explícita
(`COPILOT_ROUTER_FS_INJECTION === "1"` o `COPILOT_ROUTER_FSYNC === "1"`), y
(2) `NODE_ENV === "test"`. Ambas deben ser verdaderas para que el seam se
active. En un runtime de producción `NODE_ENV` nunca es `"test"`, así que un
usuario que ponga la env var por accidente en su shell no puede armar un fallo
ni alterar la ruta de escritura. El script `npm test` fija `NODE_ENV=test`
mediante `scripts/run-tests.mjs` (cross-platform, cero dependencias), de modo
que las suites de test que dependen del seam siguen funcionando. Los guards a
nivel de fuente en `model-router/test/atomic-write.test.mjs` fijan el doble gate
para que un refactor futuro no pueda eliminar silenciosamente ninguna de las
dos condiciones.

### Deterministic fs-error injection suites (issue #634)

EN: The fs-fault injection suites (`model-router/test/persistence-errors.test.mjs`
and `model-router/test/error-hygiene.test.mjs`) arm single-shot errno failures
through the seam above — that part is fully deterministic. The nondeterminism
reported on Windows with Node v26 came from the **real-fs happy-path operations**
those suites also perform next to the injected calls: seed writes, healthy
`saveRouting`/`saveRouter`/`undoRouting` round-trips (writeAtomic = tmp write +
rename, plus the raw `copyFile` backup) and file reads. An antivirus scan or the
search indexer can hold a transient lock on a just-written file, surfacing as a
real `EPERM`/`EBUSY`/`EACCES` that has nothing to do with the injected errno —
12 local failures on Windows Node 26 while the CI matrix (Node 22/24) stayed
green.

The policy, matching the transient-retry pattern `removeTempDir` (#143) and
`atomic-write.test.mjs` already use:

1. **Wrap happy-path real-fs ops** with `retryTransientFs`
   (`model-router/test/suite-helpers.mjs`): it retries only on
   `EPERM`/`EBUSY`/`EACCES`, up to 5 attempts with linear backoff (120 ms ×
   attempt number), and rethrows any other errno immediately.
2. **Never wrap the injected-failure calls** (`injectFsFailure` +
   `assert.rejects`): the seam is one-shot, so a retry would let the write
   succeed after the injected errno already fired and break the rejection
   assertion. Their errno is the contract under test and must propagate verbatim.
3. **No skips.** Skip count is **0**: the suites run deterministically on every
   platform — including local Windows Node 26 — and on the CI matrix, so
   `npm test` is green everywhere without platform-conditional skips.

ES: Las suites de inyección de fallos fs
(`model-router/test/persistence-errors.test.mjs` y
`model-router/test/error-hygiene.test.mjs`) arman fallos de errno de un solo uso
a través del seam de arriba — esa parte es totalmente determinista. La
nondeterminismo reportado en Windows con Node v26 venía de las
**operaciones reales de fs del camino sano** que esas suites también ejecutan
junto a las llamadas inyectadas: escrituras de semilla, round-trips sanos de
`saveRouting`/`saveRouter`/`undoRouting` (writeAtomic = escritura tmp + rename,
más el `copyFile` crudo del backup) y lecturas de ficheros. Un escaneo del
antivirus o el indexador pueden mantener un lock transitorio sobre un fichero
recién escrito, lo que se manifiesta como un `EPERM`/`EBUSY`/`EACCES` real sin
relación con el errno inyectado — 12 fallos locales en Windows Node 26 mientras
la matriz CI (Node 22/24) seguía en verde.

La política, siguiendo el patrón de reintento transitorio que ya usan
`removeTempDir` (#143) y `atomic-write.test.mjs`:

1. **Envolver las operaciones reales del camino sano** con `retryTransientFs`
   (`model-router/test/suite-helpers.mjs`): reintenta solo sobre
   `EPERM`/`EBUSY`/`EACCES`, hasta 5 intentos con backoff lineal (120 ms ×
   número de intento), y relanza de inmediato cualquier otro errno.
2. **Nunca envolver las llamadas de fallo inyectado** (`injectFsFailure` +
   `assert.rejects`): el seam es de un solo uso, así que un reintento dejaría
   que la escritura tuviera éxito después de que el errno inyectado ya se hubiera
   disparado, rompiendo la aserción de rechazo. Su errno es el contrato bajo
   prueba y debe propagarse verbatim.
3. **Sin skips.** El conteo de skips es **0**: las suites corren de forma
   determinista en toda plataforma — incluida la local Windows Node 26 — y en la
   matriz CI, de modo que `npm test` está verde en todas partes sin skips
   condicionales por plataforma.

### Prohibited pattern: `new Function()` / Patrón prohibido: `new Function()` (issue #497)

EN: `new Function()` is **forbidden in production code**. It is `eval` in
disguise: it defeats CSP, hides dependencies from static analysis and review,
and makes shipped behavior unauditable. The only sanctioned use in this repo is
inside test files that need to execute actually-shipped code with fixed
inputs — e.g. `model-router/test/degraded-warning-i18n.test.mjs` evaluates the
real `degradedWarningText` with a pinned `UI_LANG` to verify its bilingual
output. That occurrence carries an explicit ⛔ comment marking it test-only.
If production code needs dynamic dispatch, use an explicit function map /
switch, never string-to-code evaluation. A PR that introduces `new Function()`
outside `model-router/test/` must be rejected in review.

ES: `new Function()` está **prohibido en código de producción**. Es `eval`
disfrazado: rompe la CSP, oculta dependencias al análisis estático y al review,
y hace que el comportamiento publicado sea inauditable. El único uso sancionado
en este repo es dentro de ficheros de test que necesitan ejecutar código real
distribuido con entradas fijas — p. ej.
`model-router/test/degraded-warning-i18n.test.mjs` evalúa el auténtico
`degradedWarningText` con un `UI_LANG` fijo para verificar su salida bilingüe.
Esa ocurrencia lleva un comentario explícito ⛔ marcándola como test-only. Si el
código de producción necesita dispatch dinámico, usa un mapa de funciones o un
switch explícito, nunca evaluación de strings como código. Un PR que introduzca
`new Function()` fuera de `model-router/test/` debe rechazarse en review.

## 2. README figure gates / Gates de cifras del README

Both READMEs are machine-checked, so documentation cannot drift from the shipped data:

- `npm run check:readme` (`scripts/check-readme.mjs`) compares the figures in `README.md` against `meta.counts` in `model-router/data/models-enriched.json` and regenerates the managed `<!-- model-counts -->` block with `--write`.
- `npm run check:readme:i18n` (`scripts/check-readme-i18n.mjs`) additionally checks that `README.en.md` carries the same generated block in English, the same `SECTION_MAP`-declared `##` sections in both languages, and matching `###`/`####` subsection counts (issues #231/#250).
- `model-router/test/check-readme.test.mjs` and `model-router/test/readme-i18n.test.mjs` run both gates plus fixture mutations inside `npm test`, so a regression cannot slip through CI.

Los dos README se comprueban automáticamente, así que la documentación no puede divergir de los datos publicados:

- `npm run check:readme` (`scripts/check-readme.mjs`) compara las cifras de `README.md` con `meta.counts` de `model-router/data/models-enriched.json` y regenera el bloque gestionado `<!-- model-counts -->` con `--write`.
- `npm run check:readme:i18n` (`scripts/check-readme-i18n.mjs`) comprueba además que `README.en.md` lleve el mismo bloque generado en inglés, las mismas secciones `##` declaradas en `SECTION_MAP` en ambos idiomas y un recuento idéntico de subsecciones `###`/`####` (issues #231/#250).
- `model-router/test/check-readme.test.mjs` y `model-router/test/readme-i18n.test.mjs` ejecutan ambos gates más mutaciones de fixture dentro de `npm test`, así que una regresión no pasa desapercibida en CI.

## 3. What CI runs / Qué ejecuta CI

`.github/workflows/test.yml` runs, in order: `node scripts/smoke.mjs`, `node scripts/test-packaging.mjs`, `node scripts/build-data.mjs --verify`, both README gates, `node scripts/check-docs-commands.mjs`, `npm run goldens:check`, `npm run goldens:guard` (the byte-exact companion gate of issue #922), `node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"` (the same command as `npm test`), `npm run e2e`, `npm run e2e:errors`, `npm run e2e:renderer` and `node scripts/check-release-integrity.mjs`. The `lint` job additionally runs the dependency audit gate `npm run audit` (`npm audit --audit-level=high`, issue #542, section 9 below). A dedicated `startup-perf-gate` job runs the server startup performance gate `npm run profile:startup:gate` (issue #544, section 10 below): worst-of-3 cold boots must stay under the documented budget or the build fails. The coverage regression gate (issues #374 + #403, section 4 below) also runs, pinned to the ubuntu + Node 22 leg, and fails the build when coverage drops below the documented floors. A dedicated `coverage-node-gate` job additionally runs the same coverage script on Node 26 and, since #429, is **blocking**: a regression on that runtime fails the build. A dedicated `install-backup-restore` job (issue #605) runs `model-router/test/install-backup-restore.test.mjs` on windows-latest: it drives the real `install.ps1` against a throwaway `COPILOT_HOME` — never the user's real tree or the browser registration — and asserts a saved `routing.json` is restored byte-for-byte across a reinstall; the same file also runs inside the `test` matrix on ubuntu-latest, so install.ps1's platform-neutral path handling is verified on both OS. A dedicated `workflow-yaml-gate` job (issue #660, section 11 below) parses every `.github/workflows/*.yml` with js-yaml in strict mode and fails the build on duplicate keys or invalid syntax before merge. Historical note: it started as the informational `coverage-node-info` job (#414), gained visible failure diagnostics in #425, and was promoted to a gate in #429 after stable three-run measurements (section 4 below).

`.github/workflows/test.yml` ejecuta, en orden: `node scripts/smoke.mjs`, `node scripts/test-packaging.mjs`, `node scripts/build-data.mjs --verify`, ambos gates del README, `node scripts/check-docs-commands.mjs`, `npm run goldens:check`, `npm run goldens:guard` (el gate compañero byte-exacto de la issue #922), `node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"` (el mismo comando que `npm test`), `npm run e2e`, `npm run e2e:errors`, `npm run e2e:renderer` y `node scripts/check-release-integrity.mjs`. También corre el gate de cobertura (issues #374 + #403, sección 4 más abajo), fijado a la pierna ubuntu + Node 22, y falla el build cuando la cobertura cae por debajo de los pisos documentados. Un job dedicado `startup-perf-gate` ejecuta el gate de performance de arranque del servidor `npm run profile:startup:gate` (issue #544, sección 10 más abajo): la peor de 3 corridas de cold boot debe quedarse bajo el presupuesto documentado o el build falla. Un job dedicado `coverage-node-gate` ejecuta además el mismo script de cobertura sobre Node 26 y, desde #429, es **bloqueante**: una regresión en ese runtime falla el build. Un job dedicado `install-backup-restore` (issue #605) ejecuta `model-router/test/install-backup-restore.test.mjs` en windows-latest: arranca el auténtico `install.ps1` contra un `COPILOT_HOME` desechable — nunca el árbol real del usuario ni el registro del navegador — y comprueba que un `routing.json` guardado se restaura byte a byte tras una reinstalación; el mismo fichero también se ejecuta dentro del matrix `test` en ubuntu-latest, así que el manejo de rutas neutral entre plataformas de install.ps1 se verifica en ambos SO. Un job dedicado `workflow-yaml-gate` (issue #660, sección 11 más abajo) parsea todos los `.github/workflows/*.yml` con js-yaml en modo estricto y falla el build ante duplicate keys o sintaxis inválida antes del merge. Nota histórica: nació como el job informativo `coverage-node-info` (#414), ganó diagnósticos de fallo visibles en #425 y fue promovido a gate en #429 tras mediciones estables de tres corridas (sección 4 más abajo).

## 4. Test coverage (regression gate) / Cobertura de tests (gate de no-regresión)

EN: `npm run test:coverage` (`node --test --experimental-test-coverage "model-router/test/**/*.test.mjs"`) runs the same unit suite as `npm test` but prints the per-file coverage summary — line, branch, function and statement percentages for every module under `model-router/`. The suite is passed as an explicit glob because Node 22 treats a bare directory argument as an entry module when combined with `--experimental-test-coverage` (MODULE_NOT_FOUND). **The script requires Node >= 21**: only Node 21+ expands the quoted glob, and since #412 `npm run test:coverage` runs `node scripts/check-coverage-node.mjs` first, which exits with a clear "use Node 22+" error on Node 20 instead of a confusing MODULE_NOT_FOUND (the CI gate is unaffected — it is pinned to ubuntu-latest + Node 22). Since #403 the coverage is also a **regression gate**: `npm run test:coverage:check` (`node scripts/check-coverage.mjs`) runs the same suite, parses the "all files" summary and fails when the metrics drop below the documented floors. The CI step in `.github/workflows/test.yml` runs this check on one matrix leg (ubuntu-latest, Node 22) so the rerun does not multiply the job cost. The floors are **lines 91%, branches 85%, functions 84%** — measured 95.32 / 90.43 / 92.42 on Node 22 and 90.67 / 86.93 / 85.28 on Node 26 (2026-12, #403); #590 re-measured after the round-18 tests (d5-d7) landed at 92.26 / 86.78 / 86.86 on Node 26 and raised lines 88→90 and functions 82→84, keeping the ~2-point cushion against the lower Node reading so a different Node minor in CI cannot flap the gate. Branches stayed at 84 through round 18 because those tests did not raise branch coverage (86.78 − 85 = 1.78 pts of margin would fall below the cushion). #619 re-measured after the round-19 tests landed at 92.28 / 86.98 / 86.74 on Node 26 (2026-12): the branch margin over the floor of 84 was +2.98 pts, clearing the ≥2-point-margin rule, so branches was raised 84→85 (post-raise margin 1.98 pts, still passing the blocking Node 26 gate). #860 re-measured on origin/main (b9eef76, rounds 20–33 tests landed) at **93.28 / 87.84–87.86 / 85.32** on Node 26 (2026-12, two local runs, ~zero variance) and applied the ratchet rule below: lines was raised 90→91 (post-raise margin +2.28 pts); branches stays 85 (87.84 − 2 = 85.84 truncates to 85, margin +2.84 pts); functions stays 84 because measured functions coverage regressed since #619 (86.74 → 85.32, margin +1.32 pts is below the 2pt cushion — the #633 low-margin warning already flags it). **Ratchet rule (#860):** a static floor freezes growth, so every deliberate re-measurement (release or round) must raise each floor to floor(measured − 2 pts) per metric and must **never** lower one; a metric whose measured coverage cannot hold the 2pt cushion keeps its current floor and stays visible via the #633 low-margin warning until tests restore the margin. Update `THRESHOLDS`, the script header, this section (EN+ES) and `model-router/test/coverage-policy.test.mjs` together. To raise or lower a floor deliberately, update `THRESHOLDS` in `scripts/check-coverage.mjs` and this section together; `--lines/--branches/--functions` CLI flags allow a temporary override for one run. Since #414 the script also logs the **margin** (measured − floor, in points) per metric, and a dedicated job runs the same script on Node 26 outside the matrix, so its incremental CI cost is a single extra Linux job with one coverage run — no matrix expansion — while making drift on the newest runtime visible early in the logs. Historical note: that leg started as the informational `coverage-node-info` job with job-level `continue-on-error: true`; #425 added a visible `::warning::` annotation and a GitHub Step Summary entry on failure so a degradation could not go unnoticed; and #429 promoted it to the **blocking** `coverage-node-gate` job — a regression on Node 26 now fails the build (measurement data below).

**Node 26 decision data / Datos de la decisión Node 26 (#429).** Three CI runs on 2026-12-06 (`workflow_dispatch` on the `dispatch-429-a/b/c` refs — [run 1](https://github.com/svg153/copilot-model-router/actions/runs/47608523250), [run 2](https://github.com/svg153/copilot-model-router/actions/runs/47608526281), [run 3](https://github.com/svg153/copilot-model-router/actions/runs/47608530167)) measured the ubuntu runner's `coverage-node-info` leg at **lines 90.52% / branches 86.14% / functions 85.71%** in all three runs (zero variance; margins +2.52 / +2.14 / +3.71 points over the floors). Three supplementary local runs on Node v26.10.0 (Windows) measured 90.56 / 86.29–86.33 / 85.71 with the same margins. Every metric stayed stably above the floors, so per the issue's decision rule the informational leg was **promoted to the gate**: the job is now `coverage-node-gate`, runs `scripts/check-coverage.mjs` on Node 26 without `continue-on-error`, and blocks the build on a regression. Floors at the time (88/84/82; 90/85/84 after #624/#631; 91/85/84 after the #860 ratchet), the matrix (`["22","24"]`) and `engines` are unchanged; the #425 step stays as a failure diagnostic (now a Step Summary entry instead of a "CI stays green" warning).

> **Policy marker (#429)**: `coverage-node-gate` is **blocking** (the job must not set `continue-on-error`); floors are lines 91 / branches 85 / functions 84. This line is machine-checked against `.github/workflows/test.yml` by `model-router/test/coverage-policy.test.mjs` — update both together.

**Node 22 gate hardening (#469).** #469 hardened `scripts/check-coverage.mjs` against a runtime fragility that once turned the coverage gate red for a non-coverage reason. Root cause (reproduced locally, see PR for #458): on Node 22, `node --test` can run a file's top-level `after()` hook **before** its registered tests when the file mixes a top-level `await import()` with hook registration (fixed in later Node releases). In `pin-validation.test.mjs` that early `after()` called `setDefaultCatalogLoader(null)`, so `detectedCatalog()` returned an empty catalog, `saveRouting`/`loadRouting` pin healing and pin validation became no-ops, and the pin-healing tests failed — on Node 22 while passing on Node 24. `check-coverage.mjs` surfaced that suite failure as an opaque "the test suite itself failed" gate error. The #458 fix isolated the persistence tests in `describe()` with a `beforeEach` that re-arms the catalog loader; #469 adds the durable guard so the class of failure stays covered and cannot be misread: the gate now (1) runs a **preflight probe** of `model-router/test/pin-validation.test.mjs` alone before the coverage run, so the pin-healing fragility is diagnosed up front instead of hiding inside a full-suite failure; (2) emits a targeted **failure hint** naming the #458/#469 hook-ordering diagnosis when the failing output contains pin/healing failures on Node 22 or older; (3) **validates the parsed measurement** — a `NaN` or out-of-range reading (e.g. a changed summary format) exits with a clear error instead of passing silently, since `NaN < floor` is false — and validates CLI floor overrides against the 0–100 range. Floors at the time (88/84/82; 90/85/84 after #624/#631; 91/85/84 after the #860 ratchet), the matrix and `engines` are unchanged; the reproduced case, the parsing/floor/diagnostic helpers and the floors are machine-checked by `model-router/test/coverage-policy.test.mjs`.

**Endurecimiento del gate en Node 22 (#469).** #469 endureció `scripts/check-coverage.mjs` frente a una fragilidad del runtime que dejó el gate de cobertura en rojo por una causa no relacionada con la cobertura. Causa raíz (reproducida localmente, ver PR de #458): en Node 22, `node --test` puede ejecutar el hook `after()` de nivel superior de un fichero **antes** de sus tests registrados cuando el fichero mezcla un `await import()` de nivel superior con el registro de hooks (corregido en versiones posteriores de Node). En `pin-validation.test.mjs` ese `after()` temprano llamaba a `setDefaultCatalogLoader(null)`, así que `detectedCatalog()` devolvía un catálogo vacío, el pin healing y la validación de pins de `saveRouting`/`loadRouting` se volvían no-ops, y los tests de pin healing fallaban — en Node 22 pasando en Node 24. `check-coverage.mjs` mostraba ese fallo de suite como un error opaco "the test suite itself failed". El fix de #458 aisló los tests de persistencia en `describe()` con un `beforeEach` que re-arma el loader del catálogo; #469 añade el guard duradero para que esta clase de fallo siga cubierta y no se malinterprete: el gate ahora (1) ejecuta un **preflight probe** de `model-router/test/pin-validation.test.mjs` solo, antes de la corrida de cobertura, para diagnosticar la fragilidad de pin healing por adelantado en lugar de esconderla dentro de un fallo de suite completa; (2) emite un **hint de fallo** dirigido que nombra el diagnóstico hook-ordering de #458/#469 cuando la salida con fallos contiene fallos de pin/healing en Node 22 o anterior; (3) **valida la medida parseada** — una lectura `NaN` o fuera de rango (p. ej. un formato de resumen cambiado) sale con un error claro en vez de pasar en silencio, dado que `NaN < floor` es falso — y valida los overrides de pisos por CLI contra el rango 0–100. Los pisos en ese momento (88/84/82; 90/85/84 tras #624/#631; 91/85/84 tras el ratchet de #860), el matrix y `engines` siguen sin cambios; el caso reproducido, los helpers de parseo/pisos/diagnóstico y los pisos están machine-checked por `model-router/test/coverage-policy.test.mjs`.

ES: `npm run test:coverage` (`node --test --experimental-test-coverage "model-router/test/**/*.test.mjs"`) ejecuta la misma suite unitaria que `npm test` pero imprime el resumen de cobertura por fichero — porcentajes de líneas, ramas, funciones y sentencias para cada módulo de `model-router/`. La suite se pasa como glob explícito porque Node 22 trata un directorio como módulo de entrada (MODULE_NOT_FOUND) al combinarse con `--experimental-test-coverage`. **El script requiere Node >= 21**: solo Node 21+ expande el glob entrecomillado, y desde #412 `npm run test:coverage` ejecuta primero `node scripts/check-coverage-node.mjs`, que en Node 20 sale con un error claro "usa Node 22+" en lugar del confuso MODULE_NOT_FOUND (el gate de CI no se ve afectado — está fijado a ubuntu-latest + Node 22). Desde #403 la cobertura es además un **gate de no-regresión**: `npm run test:coverage:check` (`node scripts/check-coverage.mjs`) ejecuta la misma suite, parsea el resumen de "all files" y falla cuando las métricas caen por debajo de los pisos documentados. El paso de CI en `.github/workflows/test.yml` ejecuta este check en una pierna del matrix (ubuntu-latest, Node 22) para que la rerun no multiplique el coste del job. Los pisos son **líneas 91%, ramas 85%, funciones 84%** — medidos 95.32 / 90.43 / 92.42 en Node 22 y 90.67 / 86.93 / 85.28 en Node 26 (2026-12, #403); #590 volvió a medir tras aterrizar las pruebas del round 18 (d5-d7): 92.26 / 86.78 / 86.86 en Node 26, y subió líneas 88→90 y funciones 82→84 manteniendo el colchón de ~2 puntos frente a la lectura más baja de Node para que un minor distinto de Node en CI no haga flaquear el gate. Ramas se quedó en 84 durante el round 18 porque esas pruebas no subieron la cobertura de ramas (86.78 − 85 = 1.78 pts de margen quedaría por debajo del colchón). #619 volvió a medir tras aterrizar las pruebas del round 19: 92.28 / 86.98 / 86.74 en Node 26 (2026-12) — el margen de ramas sobre el piso de 84 era +2.98 pts, superando la regla de ≥2 puntos de margen, así que ramas subió 84→85 (margen tras la subida de 1.98 pts, sigue pasando el gate bloqueante de Node 26). #860 volvió a medir sobre origin/main (b9eef76, con las pruebas de los rounds 20–33 ya aterrizadas) y dio **93.28 / 87.84–87.86 / 85.32** en Node 26 (2026-12, dos corridas locales, varianza ~cero), aplicando la regla de ratchet de abajo: líneas subió 90→91 (margen tras la subida +2.28 pts); ramas se queda en 85 (87.84 − 2 = 85.84 trunca a 85, margen +2.84 pts); funciones se queda en 84 porque la cobertura de funciones medida retrocedió desde #619 (86.74 → 85.32, margen +1.32 pts por debajo del colchón de 2 pts — el aviso de margen bajo de #633 ya lo señala). **Regla de ratchet (#860):** un piso estático congela el crecimiento, así que cada re-medición deliberada (release o round) debe subir cada piso a floor(medido − 2 pts) por métrica y **nunca** bajarlo; una métrica cuya cobertura medida no sostiene el colchón de 2 pts mantiene su piso actual y sigue visible vía el aviso de margen bajo de #633 hasta que los tests restauren el margen. Actualiza `THRESHOLDS`, la cabecera del script, esta sección (EN+ES) y `model-router/test/coverage-policy.test.mjs` a la vez. Para subir o bajar un piso de forma deliberada, actualiza `THRESHOLDS` en `scripts/check-coverage.mjs` y esta sección a la vez; los flags CLI `--lines/--branches/--functions` permiten un override temporal para una ejecución. Desde #414 el script también imprime el **margen** (medido − piso, en puntos) por métrica, y un job dedicado ejecuta el mismo script sobre Node 26 fuera del matrix, así que su coste de CI incremental es un único job Linux extra con una ejecución de cobertura — sin expansión del matrix — mientras hace visible temprano en los logs la deriva del runtime más nuevo. Nota histórica: esa pierna nació como el job informativo `coverage-node-info` con `continue-on-error: true` a nivel de job; #425 añadió una anotación `::warning::` visible y una entrada en el GitHub Step Summary en caso de fallo para que la degradación no pasara desapercibida; y #429 la promovió al job **bloqueante** `coverage-node-gate` — una regresión en Node 26 ahora falla el build (datos de medición abajo).

**Datos de la decisión Node 26 / Node 26 decision data (#429).** Tres corridas de CI el 2026-12-06 (`workflow_dispatch` sobre las refs `dispatch-429-a/b/c` — [run 1](https://github.com/svg153/copilot-model-router/actions/runs/47608523250), [run 2](https://github.com/svg153/copilot-model-router/actions/runs/47608526281), [run 3](https://github.com/svg153/copilot-model-router/actions/runs/47608530167)) midieron la pierna `coverage-node-info` del runner ubuntu en **líneas 90.52% / ramas 86.14% / funciones 85.71%** en las tres (varianza cero; márgenes +2.52 / +2.14 / +3.71 puntos sobre los pisos). Tres corridas locales complementarias en Node v26.10.0 (Windows) midieron 90.56 / 86.29–86.33 / 85.71 con los mismos márgenes. Todas las métricas se mantuvieron establemente por encima de los pisos, así que según la regla de decisión de la issue la pierna informativa se **promovió a gate**: el job ahora es `coverage-node-gate`, ejecuta `scripts/check-coverage.mjs` en Node 26 sin `continue-on-error` y bloquea el build ante una regresión. Los pisos en ese momento (88/84/82; 90/85/84 tras #624/#631; 91/85/84 tras el ratchet de #860), el matrix (`["22","24"]`) y `engines` siguen sin cambios; el paso de #425 se conserva como diagnóstico de fallo (ahora una entrada de Step Summary en lugar del aviso "CI stays green"). El marcador de política en inglés de arriba es el que verifica el guard.

## 5. Node.js support policy / Política de soporte de Node.js

EN: CI tests the last two Node.js LTS majors — currently 22 and 24 — via the matrix in `.github/workflows/test.yml` (`node: ["22", "24"]`), on both ubuntu-latest and windows-latest. `engines` in `package.json` requires `>=22`: Node 20 reached end-of-life on 2026-04-30 and is no longer tested (#416). The coverage regression gate runs on a single matrix leg (ubuntu-latest, Node 22, section 4 above) so the coverage rerun does not multiply the job cost; since #429 a dedicated `coverage-node-gate` job also gates the Node 26 coverage on ubuntu (section 4). If a Node 24 leg fails because of a real incompatibility, the documented fallback is to keep the matrix at `["22"]` until the incompatibility is fixed, and note the reason in the PR. Since #738 the repo root ships a `.nvmrc` pinning Node 22 (the version the main CI jobs run on): run `nvm use` (or `fnm` / `volta` / `nvm-windows` on Windows) before local development to avoid dev↔CI runtime drift. The `engines.node` field stays advisory (`>=22`) so Node 26 users are not blocked.

ES: CI prueba los dos últimos majors LTS de Node.js — actualmente 22 y 24 — mediante el matrix de `.github/workflows/test.yml` (`node: ["22", "24"]`), tanto en ubuntu-latest como en windows-latest. `engines` en `package.json` requiere `>=22`: Node 20 alcanzó su fin de vida el 2026-04-30 y ya no se prueba (#416). El gate de cobertura de no-regresión se ejecuta en una sola pierna del matrix (ubuntu-latest, Node 22, sección 4 de arriba) para que la rerun de cobertura no multiplique el coste del job; desde #429 un job dedicado `coverage-node-gate` también gatea la cobertura en Node 26 sobre ubuntu (sección 4). Si una pierna de Node 24 falla por una incompatibilidad real, el fallback documentado es dejar el matrix en `["22"]` hasta corregir la incompatibilidad, anotando el motivo en el PR. Desde #738 la raíz del repo incluye un `.nvmrc` que fija Node 22 (la versión sobre la que corren los jobs principales de CI): ejecuta `nvm use` (o `fnm` / `volta` / `nvm-windows` en Windows) antes del desarrollo local para evitar drift de runtime dev↔CI. El campo `engines.node` sigue siendo advisory (`>=22`) para no bloquear a quien usa Node 26.

## 6. Timing-sensitive tests (budget policy) / Tests sensibles a timers (política de presupuestos)

EN: Tests that depend on real wall-clock timers — request timeouts, idle
thresholds, slow-drip bodies, debounce and fuzz over time — must budget for
coverage instrumentation and loaded CI runners, not just a fast local machine.
The rules, learned from issue #415 (the slow-drip test in
`model-router/test/request-timeout.test.mjs` flaked with a 300 ms budget and
120 ms drip gaps under the #403 coverage gate, and was mitigated in #410 by
raising `requestTimeoutMs` to 600 ms):

1. **Budget ≥ 2x the expected interval.** Any configured timing value a test
   exercises against another (e.g. a server `requestTimeoutMs` vs a client
   drip `gapMs`) needs at least a 2x margin. 600 ms against 120 ms gaps is the
   reference shape; a budget that is only slightly larger than the interval
   will flake the moment the event loop slows down.
2. **Deterministic seeds for temporal fuzz.** Time-based fuzzing or
   randomized delay injection must use seeded, reproducible values (fixed seed
   or explicit constants), never `Math.random()` alone, so a failure can be
   replayed exactly.
3. **Be wary of small margins under coverage (< 100 ms).** Coverage
   instrumentation (`--experimental-test-coverage`) and busy runners stretch
   every timer callback; margins below ~100 ms between "must fire" and "must
   not fire" thresholds are not reliable. Prefer widening the budget or the
   gap instead of retrying.

When you change a timing constant, update the test's comment and this policy
together, and run the affected test at least three times (`node --test`)
before committing — once is not evidence of stability.

ES: Los tests que dependen de timers reales del reloj — timeouts de petición,
umbrales de inactividad, cuerpos slow-drip, debounce y fuzz sobre el tiempo —
deben presupuestar para la instrumentación de cobertura y los runners de CI
cargados, no solo para una máquina local rápida. Las reglas, aprendidas de la
issue #415 (el test slow-drip de `model-router/test/request-timeout.test.mjs`
hacía flake con un presupuesto de 300 ms y gaps de drip de 120 ms bajo el gate
de cobertura de #403, y se mitigó en #410 subiendo `requestTimeoutMs` a 600
ms):

1. **Presupuesto ≥ 2x el intervalo esperado.** Cualquier valor de timing
   configurado que un test ejerce contra otro (p. ej. un `requestTimeoutMs`
   del servidor frente a un `gapMs` de drip del cliente) necesita al menos un
   margen de 2x. 600 ms contra gaps de 120 ms es la forma de referencia; un
   presupuesto apenas mayor que el intervalo flaqueará en cuanto el event loop
   se ralentice.
2. **Semillas deterministas para fuzz temporal.** El fuzzing basado en tiempo
   o la inyección aleatoria de retardos debe usar valores reproducibles con
   semilla (semilla fija o constantes explícitas), nunca solo
   `Math.random()`, para poder reejecutar un fallo exactamente.
3. **Prudencia con márgenes pequeños bajo cobertura (< 100 ms).** La
   instrumentación de cobertura (`--experimental-test-coverage`) y los runners
   ocupados estiran cada callback de timer; márgenes de menos de ~100 ms entre
   umbrales de "debe dispararse" y "no debe dispararse" no son fiables.
   Prefiere ampliar el presupuesto o el gap antes que reintentar.

Cuando cambies una constante de timing, actualiza el comentario del test y
esta política a la vez, y corre el test afectado al menos tres veces
(`node --test`) antes de commitear — una corrida no es evidencia de
estabilidad.

## 7. Release trigger policy / Política de disparo de releases

EN: `.github/workflows/release.yml` runs on every push to `main` whose diff
touches `model-router/**` (the shipped extension) or `scripts/**` (the
operational scripts — smoke, e2e, coverage and release tooling — are part of
the product surface, issue #427), and can also be started manually via
`workflow_dispatch`. Everything else deliberately does **not** trigger a
release: `docs/**`, `.github/workflows/**`, the READMEs, `CHANGELOG.md` and
`.software-factory/**` are all outside the trigger paths. The recursion guard
holds after the paths were widened: the automatic version-bump commit touches
only `package.json` and `package-lock.json` at the repo root and the CHANGELOG
commit only `CHANGELOG.md` and `CHANGELOG-history.md`, none under a trigger path — and both commit
messages carry `[skip ci]` as belt and braces for workflows without path
filters. Since issue #515 the bump step also rewrites the two version fields
in `package-lock.json` (dependency resolutions untouched) so the lock never
lags behind `package.json`; a repo-only test
(`model-router/test/release-integrity/lock-sync.test.mjs`) fails the suite on
any drift.

ES: `.github/workflows/release.yml` se ejecuta en cada push a `main` cuyo diff
toca `model-router/**` (la extensión publicada) o `scripts/**` (los scripts
operativos — smoke, e2e, cobertura y tooling de release — forman parte de la
superficie del producto, issue #427), y también puede arrancarse manualmente
vía `workflow_dispatch`. Todo lo demás **no** dispara release de forma
deliberada: `docs/**`, `.github/workflows/**`, los README, `CHANGELOG.md` y
`.software-factory/**` quedan fuera de los paths de disparo. El guard de
recursión sigue intacto tras ampliar los paths: el commit automático de bump
de versión solo toca `package.json` y `package-lock.json` en la raíz del repo
y el commit del CHANGELOG solo `CHANGELOG.md` y `CHANGELOG-history.md`, ninguno bajo un path de
disparo — y ambos mensajes llevan `[skip ci]` como doble garantía para los
workflows sin filtro de paths. Desde la issue #515 el paso de bump también
reescribe los dos campos de versión de `package-lock.json` (las resoluciones
de dependencias quedan intactas) para que el lock nunca se quede atrás de
`package.json`; un test repo-only
(`model-router/test/release-integrity/lock-sync.test.mjs`) falla la suite ante
cualquier deriva.

**Release window / Ventana de releases (issue #636):**

EN: automatic releases are batched per merge window. Before bumping, the
workflow checks how old the previous release is (`gh api .../releases/latest`);
if it is younger than `RELEASE_WINDOW_HOURS` (default: 24), the push-triggered
run publishes nothing — no bump, no tag, no release — and the next push after
the window releases everything merged since the last tag in a single release.
Manual `workflow_dispatch` runs always publish immediately (window bypassed).
The check is fail-open: if the previous release cannot be resolved, the run
releases as before, so an API hiccup never silently stalls releases. The bump,
tagging, rollback and integrity gates are byte-identical to the pre-#636 flow
when a release does run; monotonic versioning is untouched. Release notes use
`gh release create --generate-notes`, which aggregates every merged PR since
the previous release — with the window, one release's notes now group the whole
window's PRs. The policy decision (batching window over per-merge releases) is
documented in issue #636 and the PR.

ES: las releases automáticas se agrupan por ventana de merge. Antes de subirla
versión, el workflow comprueba la antigüedad de la release anterior (`gh api
.../releases/latest`); si tiene menos de `RELEASE_WINDOW_HOURS` (por defecto:
24 h), el run disparado por push no publica nada — sin bump, sin tag, sin
release — y el primer push posterior a la ventana publica todo lo mergeado
desde la última etiqueta en una sola release. Los runs manuales
(`workflow_dispatch`) publican siempre de inmediato (ventana omitida). La
comprobación es fail-open: si no se puede resolver la release anterior, el run
publica como antes, de modo que un fallo de la API nunca detiene las releases
en silencio. El bump, el tagging, el rollback y los gates de integridad son
idénticos al flujo anterior a #636 cuando sí hay release; el versionado
monotónico queda intacto. Las notas usan `gh release create --generate-notes`,
que agrega todos los PRs mergeados desde la release anterior — con la ventana,
las notas de una release agrupan ahora todos los PRs de esa ventana. La
decisión (ventana de agrupación frente a releases por merge) está documentada
en la issue #636 y en el PR.

## 8. GitHub Actions pinning policy / Política de pin de GitHub Actions

EN: every `uses:` directive in `.github/workflows/*.yml` must pin the action
to a full 40-hex commit SHA with a version comment, e.g.
`uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7`
(issue #428). Movable refs (`@v7`, `@main`) are a supply-chain risk: the ref
can be repointed at different code after review, so an audit that passed once
no longer describes what actually runs. Dependabot (`github-actions`
ecosystem) keeps the SHAs updated automatically. The policy is enforced by the
regression guard `model-router/test/workflow-action-pins.test.mjs`, which
fails `npm test` when any `uses:` lacks a 40-hex SHA or its SHA pin is missing
the `# vX.Y.Z` comment. When updating an action, replace the SHA and the
comment in the same commit so the diff stays reviewable.

ES: toda directiva `uses:` en `.github/workflows/*.yml` debe fijar la action a
un SHA completo de 40 hex con comentario de versión, p. ej.
`uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7`
(issue #428). Las refs movibles (`@v7`, `@main`) son un riesgo de cadena de
suministro: la ref puede re-apuntar a código distinto tras la revisión, de
modo que una auditoría que pasó una vez ya no describe lo que se ejecuta de
realmente. Dependabot (ecosistema `github-actions`) mantiene los SHA
actualizados automáticamente. La política la aplica el guard de no-regresión
`model-router/test/workflow-action-pins.test.mjs`, que falla `npm test` cuando
algún `uses:` carece de SHA de 40 hex o cuando su pin SHA no lleva el
comentario `# vX.Y.Z`. Al actualizar una action, sustituye el SHA y el
comentario en el mismo commit para que el diff siga siendo revisable.

## 9. Dependency audit policy (supply-chain gate) / Política de auditoría de dependencias (gate de cadena de suministro)

EN: every push and PR runs `npm run audit`
(`npm audit --audit-level=high`, issue #542) as a step in the `lint` job of
`.github/workflows/test.yml`. **What is blocked:** any dependency-tree
vulnerability with severity **high** or **critical** fails the gate (npm exits
non-zero); low/moderate findings are reported in the log but do not block. The
step uses no secrets: `npm audit` reads `package-lock.json` and queries only
the public npm advisory database. Local equivalent: `npm run audit` after
`npm ci`. **Temporary allowlist for transitive dependencies:** `npm audit`
has no per-package ignore list, so an exception is never silent. To request
one, open an issue titled `audit exception: <advisory id> — <package>`
documenting the advisory URL, the package path that pulls it in (transitive),
why no fix/override is available yet, an owner and an expiry date. While the
issue is open, the only sanctioned relief is a reviewed PR that changes the CI
step to `npm audit --audit-level=critical` **and** updates this section to
record the exception, the issue link and the expiry. Forbidden shortcuts:
`continue-on-error`, `|| true`, or removing the step without an issue. When a
fix lands, bump the dependency (or add an `overrides` entry), restore
`--audit-level=high` and close the exception issue. The gate is machine-checked
by `model-router/test/audit-gate-policy.test.mjs`: it fails `npm test` if the
workflow step, the `audit` script or the documented threshold drift apart.
Verifying the gate fails on a vulnerable dependency (local fixture): in a
throwaway clone add a devDependency with a known high advisory (e.g.
`npm i semver@7.5.1` — GHSA-c2qf-rxjj-qqgw, ReDoS), run
`npm run audit`, confirm exit code 1, then revert.

ES: cada push y PR ejecuta `npm run audit`
(`npm audit --audit-level=high`, issue #542) como step del job `lint` de
`.github/workflows/test.yml`. **Qué se bloquea:** cualquier vulnerabilidad del
árbol de dependencias de severidad **high** o **critical** hace fallar el gate
(npm sale con código no cero); los hallazgos low/moderate se reportan en el log
pero no bloquean. El step no usa secretos: `npm audit` lee
`package-lock.json` y solo consulta la base de datos pública de advisories de
npm. Equivalente local: `npm run audit` tras `npm ci`. **Allowlist temporal
para dependencias transitivas:** `npm audit` no tiene lista de ignores por
paquete, así que una excepción nunca es silenciosa. Para pedirla, abre una
issue titulada `audit exception: <id del advisory> — <paquete>` documentando la
URL del advisory, la ruta del paquete que la arrastra (transitiva), por qué aún
no hay fix/override disponible, un responsable y una fecha de expiración.
Mientras la issue esté abierta, el único alivio sancionado es un PR revisado
que cambie el step de CI a `npm audit --audit-level=critical` **y** actualice
esta sección para registrar la excepción, el enlace a la issue y la expiración.
Atajos prohibidos: `continue-on-error`, `|| true` o eliminar el step sin una
issue. Cuando llegue un fix, sube la dependencia (o añade una entrada
`overrides`), restaura `--audit-level=high` y cierra la issue de excepción. El
gate está machine-checked por `model-router/test/audit-gate-policy.test.mjs`:
falla `npm test` si el step del workflow, el script `audit` o el umbral
documentado divergen. Verificar localmente que el gate falla con una dep
vulnerable (fixture): en un clon desechable añade una devDependency con un
advisory high conocido (p. ej. `npm i semver@7.5.1` — GHSA-c2qf-rxjj-qqgw), ejecuta
`npm run audit`, confirma exit code 1 y revierte.

> **Policy marker (#542)**: the audit gate is **blocking** (`npm run audit` =
> `npm audit --audit-level=high`, no `continue-on-error`); threshold is
> **high**. This line is machine-checked against
> `.github/workflows/test.yml` and `package.json` by
> `model-router/test/audit-gate-policy.test.mjs` — update them together.

## 10. Server startup performance gate / Gate de performance de arranque del servidor

EN: a dedicated `startup-perf-gate` job in `.github/workflows/test.yml` runs
`npm run profile:startup:gate` (`node scripts/profile-server-startup.mjs
--gate`, issue #544) on every push and PR. The script boots the real loopback
server in a child process (throwaway `COPILOT_HOME`, stub catalog) 3 times,
measures **process start → listening** for each cold boot and fails when the
**worst** measurement exceeds the budget — worst-of-N keeps the gate honest
about tail latency instead of averaging a spike away. **Threshold: 2000 ms**
(`GATE_BUDGET_MS` in the script, overridable per run with `--budget-ms M`).

**Calibration data (3 runs, 2026-12-07, dev box, Node v26.10.0, Windows):**
process start → listening measured **75.6 / 68.1 / 80.9 ms** (worst 80.9 ms).
The #309 profiler stages on the same boots: import graph ≈ 55 ms, `listening`
stage total 14.5–15.1 ms, first `GET /routing` after listen 17.1–18.2 ms. The
2000 ms budget is ≈ 25× the worst calibrated reading, deliberately loose:
shared CI runners can be several times slower on cold `node:*` imports (the
same anti-flakiness reasoning as the 5000 ms ceiling in
`model-router/test/server-startup-profile.test.mjs` and the timing-budget
policy of section 6). The gate still catches the regression class it exists
for: a heavy module added to the boot graph, a blocking call introduced in a
boot stage, or an event-loop stall before `listen()`.

**How to update the threshold:** re-run `node scripts/profile-server-startup.mjs
--gate --runs 5` on the target runner class, take the worst reading, and set
the new budget at ≥ 3× it with headroom for slower CI hardware; update
`GATE_BUDGET_MS` in `scripts/profile-server-startup.mjs`, the calibration
numbers above and this paragraph in the same PR. A deliberate loosening never
needs an issue; a budget **below** the calibrated worst reading must be
justified with fresh multi-run data in the PR.

Verifying the gate fails on an artificial regression (local): run
`node scripts/profile-server-startup.mjs --gate --budget-ms 1 --runs 1` and
confirm exit code 1 with a `FAIL` verdict, then rerun without `--budget-ms`
and confirm exit code 0. `model-router/test/startup-perf-gate-policy.test.mjs`
machine-checks that the workflow job, the npm script and this section stay in
sync and that an artificially tiny budget actually fails the gate.

ES: un job dedicado `startup-perf-gate` en `.github/workflows/test.yml` ejecuta
`npm run profile:startup:gate` (`node scripts/profile-server-startup.mjs
--gate`, issue #544) en cada push y PR. El script arranca el servidor
loopback real en un proceso hijo (`COPILOT_HOME` desechable, catálogo stub) 3
veces, mide **inicio del proceso → listening** en cada cold boot y falla cuando
la **peor** medida supera el presupuesto — worst-of-N mantiene el gate honesto
sobre la latencia de cola en vez de promediar un pico. **Umbral: 2000 ms**
(`GATE_BUDGET_MS` en el script, override por corrida con `--budget-ms M`).

**Datos de calibración (3 corridas, 2026-12-07, dev box, Node v26.10.0,
Windows):** inicio del proceso → listening midió **75.6 / 68.1 / 80.9 ms**
(peor 80.9 ms). Las etapas del profiler de #309 en los mismos boots: grafo de
imports ≈ 55 ms, etapa `listening` total 14.5–15.1 ms, primer `GET /routing`
tras listen 17.1–18.2 ms. El presupuesto de 2000 ms es ≈ 25× la peor lectura
calibrada, deliberadamente holgado: los runners compartidos de CI pueden ser
varias veces más lentos en imports fríos de `node:*` (la misma razonabilidad
anti-flakiness del techo de 5000 ms en
`model-router/test/server-startup-profile.test.mjs` y la política de
presupuestos de timing de la sección 6). El gate sigue capturando la clase de
regresión para la que existe: un módulo pesado añadido al grafo de arranque,
una llamada bloqueante introducida en una etapa de boot o un stall del event
loop antes de `listen()`.

**Cómo actualizar el umbral:** vuelve a ejecutar
`node scripts/profile-server-startup.mjs --gate --runs 5` en la clase de
runner objetivo, toma la peor lectura y fija el nuevo presupuesto en ≥ 3× ella
con margen para hardware de CI más lento; actualiza `GATE_BUDGET_MS` en
`scripts/profile-server-startup.mjs`, las cifras de calibración de arriba y
este párrafo en el mismo PR. Un relajamiento deliberado nunca necesita issue;
un presupuesto **por debajo** de la peor lectura calibrada debe justificarse
con datos frescos de varias corridas en el PR.

Verificar que el gate falla con una regresión artificial (local): ejecuta
`node scripts/profile-server-startup.mjs --gate --budget-ms 1 --runs 1` y
confirma exit code 1 con veredicto `FAIL`, luego reimprime sin `--budget-ms` y
confirma exit code 0. `model-router/test/startup-perf-gate-policy.test.mjs`
comprueba machine-checked que el job del workflow, el script npm y esta sección
se mantienen sincronizados y que un presupuesto artificialmente diminuto hace
fallar de verdad el gate.

> **Policy marker (#544)**: the startup perf gate is **blocking**
> (`startup-perf-gate` job, `npm run profile:startup:gate`, no
> `continue-on-error`); threshold is **2000 ms** (`GATE_BUDGET_MS`). This line
> is machine-checked against `.github/workflows/test.yml`, `package.json` and
> `scripts/profile-server-startup.mjs` by
> `model-router/test/startup-perf-gate-policy.test.mjs` — update them together.

## 11. Workflow YAML validation gate / Gate de validación YAML de workflows (issue #660)

EN: A dedicated `workflow-yaml-gate` job in `.github/workflows/test.yml` runs
`npm run validate:workflows` (`scripts/validate-workflows.mjs`, issue #660) on
every push and PR. The script parses **every** `.github/workflows/*.yml` with
js-yaml in strict mode (`uniqueKeys: true`) and fails the build on duplicate
mapping keys or invalid YAML syntax — the regression class of #647/#656, where
a workflow YAML with a duplicated key merged silently and the breakage only
surfaced on the next scheduled run. js-yaml is a **devDependency** (the repo
runtime stays zero-dependency), so the job runs `npm ci` before the gate. The
unit test `model-router/test/validate-workflows.test.mjs` pins both halves:
the real workflows parse cleanly, and the fixtures
`model-router/test/fixtures/workflow-duplicate-key.yml` /
`workflow-invalid-syntax.yml` make the CLI exit non-zero with a readable
finding. The fixtures are intentionally broken — do not "fix" them; the test
matrix skips the file when js-yaml is absent (the matrix runs without
`npm ci`), exactly like the lint job's `renderer-no-innerhtml` run. The gate
is **blocking**: no `continue-on-error`. Exit codes follow the #275
convention: 0 clean, 1 findings, 2 usage error.

ES: un job dedicado `workflow-yaml-gate` en `.github/workflows/test.yml`
ejecuta `npm run validate:workflows` (`scripts/validate-workflows.mjs`,
issue #660) en cada push y PR. El script parsea **todos** los
`.github/workflows/*.yml` con js-yaml en modo estricto (`uniqueKeys: true`) y
falla el build ante duplicate mapping keys o sintaxis YAML inválida — la clase
de regresión de #647/#656, donde un workflow YAML con una clave duplicada se
mergeó en silencio y el daño solo salió en la siguiente corrida programada.
js-yaml es una **devDependency** (el runtime del repo sigue sin dependencias),
así que el job ejecuta `npm ci` antes del gate. El test unitario
`model-router/test/validate-workflows.test.mjs` fija ambas mitades: los
workflows reales parsean limpio, y los fixtures
`model-router/test/fixtures/workflow-duplicate-key.yml` /
`workflow-invalid-syntax.yml` hacen que el CLI salga con código distinto de
cero con un hallazgo legible. Los fixtures están rotos a propósito — no los
"arregles"; el matrix de tests salta el fichero cuando js-yaml no está
instalado (el matrix corre sin `npm ci`), igual que la corrida
`renderer-no-innerhtml` del job lint. El gate es **bloqueante**: sin
`continue-on-error`. Los códigos de salida siguen la convención de #275: 0
limpio, 1 hallazgos, 2 error de uso.

## 12. Renderer flows performance bench / Bench de performance de los flows del renderer (issue #789)

EN: `npm run bench:renderer` (`scripts/bench-renderer.mjs`, issue #789) measures the three
renderer hot flows named in the issue — `renderCatalog()` over a 960-model catalog
(12 providers x 80), `renderRouters()` over 40 routers and `computeImportProfileDiff()`
over a 200-item bulk profile — with `performance.now()` on the **shipped** client code:
the same `CLIENT_*` template strings the canvas page mounts, executed in a `vm` over the
toy DOM (the technique of the renderer-flows helpers and the #769/#747 perf tests).
Headless: no browser, no server, zero dependencies, and the bench stays **out of
`npm test`** (scripts/ is not in the test glob); only the CLI contract is pinned by
`model-router/test/bench-renderer.test.mjs`.

Budgets, per flow and against the committed baseline
`scripts/bench-renderer.baseline.json` (median milliseconds per flow):

| Band | Threshold | Behaviour |
| --- | --- | --- |
| SOFT | median > 1.5x baseline (`--soft-factor`) | prints a warning, exit 0 |
| HARD | median > 3x baseline (`--hard-factor`) | exit 1 |

Regenerate the baseline after an intentional renderer change (or when the machine that
produced it is no longer representative):

```bash
node scripts/bench-renderer.mjs --update-baseline
```

**Runtime alignment (issue #800):** the `renderer-perf-bench` CI job runs node 22, so
regenerate the baseline with a node 22 runtime (`node --version` is recorded in the
baseline JSON) — medians drift between node majors and a baseline recorded on another
major skews the ratio bands. The committed baseline is still a single-machine reference,
not a cross-platform guarantee; the budgets' headroom absorbs the remaining OS noise.

Commit the rewritten `scripts/bench-renderer.baseline.json` in the same PR — a baseline
regenerated silently would erase the regression the bench exists to catch. Options:
`--iters N` (also `BENCH_RENDERER_ITERS`), `--soft-factor F`, `--hard-factor F`,
`--baseline PATH`, `--no-gate` (report-only), `--flow NAME` (repeatable). Exit codes
follow the #275 convention: 0 clean (soft warnings allowed), 1 hard breach, 2 usage
error. CI: the `renderer-perf-bench` job in `.github/workflows/test.yml` runs
`npm run bench:renderer` with job-level `continue-on-error: true` — **non-blocking**
during the stabilization phase, so a breach is visible without turning CI red. Remove
that key once the job is stable across 3+ runs (the promotion path the coverage gate
took from #414 to #429, section 4).

ES: `npm run bench:renderer` (`scripts/bench-renderer.mjs`, issue #789) mide los tres
flows calientes del renderer que nombra la issue — `renderCatalog()` sobre un catálogo
de 960 modelos (12 proveedores x 80), `renderRouters()` sobre 40 routers y
`computeImportProfileDiff()` sobre un perfil bulk de 200 ítems — con `performance.now()`
sobre el código cliente **realmente enviado**: los mismos strings de plantilla
`CLIENT_*` que monta la página del canvas, ejecutados en un `vm` sobre el DOM de juguete
(la técnica de los helpers de renderer-flows y los tests de perf #769/#747). Headless:
sin navegador, sin servidor, cero dependencias, y el bench queda **fuera de
`npm test`** (scripts/ no está en el glob de tests); solo `model-router/test/
bench-renderer.test.mjs` fija el contrato de la CLI.

Presupuestos, por flow y contra el baseline versionado
`scripts/bench-renderer.baseline.json` (milisegundos de mediana por flow):

| Banda | Umbral | Comportamiento |
| --- | --- | --- |
| SOFT | mediana > 1.5x baseline (`--soft-factor`) | imprime un warning, exit 0 |
| HARD | mediana > 3x baseline (`--hard-factor`) | exit 1 |

Regenera el baseline tras un cambio intencionado del renderer (o cuando la máquina que
lo produjo deje de ser representativa):

```bash
node scripts/bench-renderer.mjs --update-baseline
```

**Alineación de runtime (issue #800):** el job CI `renderer-perf-bench` corre node 22,
así que regenera el baseline con un runtime node 22 (`node --version` queda grabado en
el JSON del baseline) — las medianas derivan entre majors de node y un baseline grabado
en otro major sesga las bandas de ratio. El baseline commiteado sigue siendo una
referencia de una sola máquina, no una garantía cross-platform; el headroom de los
budgets absorbe el ruido restante del SO.

Commitea el `scripts/bench-renderer.baseline.json` reescrito en la misma PR — un
baseline regenerado en silencio borraría la regresión que el bench existe para
cazar. Opciones: `--iters N` (también `BENCH_RENDERER_ITERS`), `--soft-factor F`,
`--hard-factor F`, `--baseline PATH`, `--no-gate` (solo informe), `--flow NAME`
(repetible). Los códigos de salida siguen la convención de #275: 0 limpio (warnings
blandos permitidos), 1 breach duro, 2 error de uso. CI: el job `renderer-perf-bench`
de `.github/workflows/test.yml` ejecuta `npm run bench:renderer` con
`continue-on-error: true` a nivel de job — **no bloqueante** durante la fase de
estabilización, para que un breach sea visible sin poner CI en rojo. Elimina esa clave
cuando el job sea estable en 3+ corridas (la ruta de promoción que siguió el gate de
cobertura de #414 a #429, sección 4).

## 13. Server hot-paths performance bench / Bench de performance de los hot-paths del servidor (issue #804)

EN: `npm run bench:server` (`scripts/bench-server.mjs`, issue #804) measures the four server
hot paths named in the issue — `loadRoutingValidate()` (`loadRouting()` on a bulk routing.json:
4 roles + 40 subagent pins validated against a 960-model catalog), `getRootUncached()` (GET /
with a fresh handler per iteration, so the #787 root cache always misses: full `renderHtml()`
plus CSP inline-hash computation), `getRootCached()` (GET / on a warmed handler: the cache-hit
path) and `bulkUpsert200()` (POST /routers/import-bulk with a 200-router profile, the
`DEFAULT_BULK_IMPORT_MAX_ITEMS` cap) — with `performance.now()` on the **shipped** server code:
`createRequestHandler()` over MockReq/MockRes fakes and a throwaway COPILOT_HOME temp dir (the
technique of `router-bulk-profiles.test.mjs`). Headless: no sockets, no browser, zero
dependencies, and the bench stays **out of `npm test`** (scripts/ is not in the test glob);
only the CLI contract is pinned by `model-router/test/bench-server.test.mjs`. Flows are
measured in order and `bulkUpsert200` runs LAST because writing 200 router files would change
the routers revision and invalidate the cached GET / fingerprint mid-measurement.

Budgets, per flow and against the committed baseline
`scripts/bench-server.baseline.json` (median milliseconds per flow):

| Band | Threshold | Behaviour |
| --- | --- | --- |
| SOFT | median > 1.5x baseline (`--soft-factor`) | prints a warning, exit 0 |
| HARD | median > 3x baseline (`--hard-factor`) | exit 1 |

Regenerate the baseline after an intentional server change (or when the machine that produced
it is no longer representative):

```bash
node scripts/bench-server.mjs --update-baseline
```

**Runtime alignment (lesson #806):** the `server-perf-bench` CI job runs node 22, so
regenerate the baseline with a node 22 runtime (`node --version` is recorded in the baseline
JSON) — medians drift between node majors and a baseline recorded on another major skews the
ratio bands. The committed baseline is still a single-machine reference, not a cross-platform
guarantee; the budgets' headroom absorbs the remaining OS noise.

Commit the rewritten `scripts/bench-server.baseline.json` in the same PR — a baseline
regenerated silently would erase the regression the bench exists to catch. The default is
**3 iterations** (the renderer bench uses 5): `bulkUpsert200` dominates the runtime because
every `saveRouter` re-snapshots the whole routers directory, so a 200-item import costs ~100k
filesystem ops (O(n²) in the item count) and takes tens of seconds on Windows — a low default
keeps the CI job well inside its 10-minute budget. Options:
`--iters N` (also `BENCH_SERVER_ITERS`), `--soft-factor F`, `--hard-factor F`, `--baseline
PATH`, `--no-gate` (report-only), `--flow NAME` (repeatable). Exit codes follow the #275
convention: 0 clean (soft warnings allowed), 1 hard breach, 2 usage error. CI: the
`server-perf-bench` job in `.github/workflows/test.yml` runs `npm run bench:server` with
job-level `continue-on-error: true` — **non-blocking** during the stabilization phase, the
same promotion path as `renderer-perf-bench` (#789). Remove that key once the job is stable
across 3+ runs (section 12).

**Promotion gate status (#817, evaluated 2026-12-09): deferred — not enough evidence yet.**
The job landed with the #804/#810 merge (`a70e273`), so only two `origin/main` runs have
existed since then, both green with a successful bench step
([run 1](https://github.com/svg153/copilot-model-router/actions/runs/48176705224) at
`a70e273`,
[run 2](https://github.com/svg153/copilot-model-router/actions/runs/48179561955) at
`e655312`). The promotion rule requires **3+ consecutive green runs** of this job before
`continue-on-error` is removed, so no workflow change was made: once a third `main` run
with a green `server-perf-bench` job exists, remove the job-level `continue-on-error: true`
from the `server-perf-bench` job in `.github/workflows/test.yml` and record the three run
links here (the same evidence format as the #429 coverage-gate promotion above).

ES: `npm run bench:server` (`scripts/bench-server.mjs`, issue #804) mide los cuatro hot-paths
del servidor que nombra la issue — `loadRoutingValidate()` (`loadRouting()` sobre un
routing.json bulk: 4 roles + 40 pins de subagentes validados contra un catálogo de 960
modelos), `getRootUncached()` (GET / con un handler nuevo por iteración, así la caché root de
#787 siempre falla: `renderHtml()` completo más el cálculo de hashes CSP inline),
`getRootCached()` (GET / sobre un handler ya caliente: el camino de acierto de caché) y
`bulkUpsert200()` (POST /routers/import-bulk con un perfil de 200 routers, el tope
`DEFAULT_BULK_IMPORT_MAX_ITEMS`) — con `performance.now()` sobre el código servidor
**realmente enviado**: `createRequestHandler()` sobre fakes MockReq/MockRes y un COPILOT_HOME
desechable en temp dir (la técnica de `router-bulk-profiles.test.mjs`). Headless: sin sockets,
sin navegador, cero dependencias, y el bench queda **fuera de `npm test`** (scripts/ no está en
el glob de tests); solo `model-router/test/bench-server.test.mjs` fija el contrato de la CLI.
Los flows se miden en orden y `bulkUpsert200` corre AL FINAL porque escribir 200 ficheros de
routers cambiaría la revisión de routers e invalidaría la fingerprint del GET / cacheado a
mitad de la medición.

Presupuestos, por flow y contra el baseline versionado
`scripts/bench-server.baseline.json` (milisegundos de mediana por flow):

| Banda | Umbral | Comportamiento |
| --- | --- | --- |
| SOFT | mediana > 1.5x baseline (`--soft-factor`) | imprime un warning, exit 0 |
| HARD | mediana > 3x baseline (`--hard-factor`) | exit 1 |

Regenera el baseline tras un cambio intencionado del servidor (o cuando la máquina que lo
produjo deje de ser representativa):

```bash
node scripts/bench-server.mjs --update-baseline
```

**Alineación de runtime (lección #806):** el job CI `server-perf-bench` corre node 22, así que
regenera el baseline con un runtime node 22 (`node --version` queda grabado en el JSON del
baseline) — las medianas derivan entre majors de node y un baseline grabado en otro major sesga
las bandas de ratio. El baseline commiteado sigue siendo una referencia de una sola máquina, no
una garantía cross-platform; el headroom de los budgets absorbe el ruido restante del SO.

Commitea el `scripts/bench-server.baseline.json` reescrito en la misma PR — un baseline
regenerado en silencio borraría la regresión que el bench existe para cazar. El default es
**3 iteraciones** (el bench del renderer usa 5): `bulkUpsert200` domina el runtime porque cada
`saveRouter` vuelve a snapshotear el directorio entero de routers, así que importar 200 ítems
cuesta ~100k operaciones de filesystem (O(n²) en el número de ítems) y toma decenas de segundos
en Windows — un default bajo mantiene el job de CI holgadamente dentro de su presupuesto de 10
minutos. Opciones:
`--iters N` (también `BENCH_SERVER_ITERS`), `--soft-factor F`, `--hard-factor F`,
`--baseline PATH`, `--no-gate` (solo informe), `--flow NAME` (repetible). Los códigos de salida
siguen la convención de #275: 0 limpio (warnings blandos permitidos), 1 breach duro, 2 error de
uso. CI: el job `server-perf-bench` de `.github/workflows/test.yml` ejecuta
`npm run bench:server` con `continue-on-error: true` a nivel de job — **no bloqueante** durante
la fase de estabilización, la misma ruta de promoción que `renderer-perf-bench` (#789).
Elimina esa clave cuando el job sea estable en 3+ corridas (sección 12).


## 14. Server cold-start bench / Bench del arranque en frío del servidor (issue #840)

EN: `npm run bench:startup` (`scripts/startup-bench.mjs`, issue #840) measures the full
server cold start the way a session experiences it: **process spawn → first HTTP 200 on
`GET /data`** (the benchmarks payload every canvas session loads). It boots the real
`startServer()` in a child process against a throwaway `COPILOT_HOME` (same isolation as
the #309/#544 profiler), and `performance.now()` is anchored at process creation, so the
measurement includes node startup, module-graph import, boot stages and first-request
handling. It complements the blocking `startup-perf-gate` (#544), which stops the clock at
`listen()` and never covers post-listen readiness.

Budget model (issue spec): a single **soft threshold, env-tunable** via `STARTUP_BUDGET_MS`
(ms; invalid or absent falls back to the `DEFAULT_BUDGET_MS` constant, currently **2000** —
calibrated on CI in issue #857; see the calibration data below). The bench runs `--runs N`
cold boots (default `STARTUP_BENCH_RUNS`, 3) and fails on the **worst** measurement —
worst-of-N keeps the gate honest about tail latency, as in #544. Exit codes follow the #275
convention: 0 within budget, 1 budget breach or failed boot probe, 2 usage error. Child
probes are bounded by a 60 s timeout (the #555 lesson: a stalled boot fails fast instead of
hanging the job).

CI: the `startup-bench` job in `.github/workflows/test.yml` runs `npm run bench:startup`
**blocking** — the calibration-phase `continue-on-error: true` was removed in issue #857
(the #789/#804/#429 promotion path), so a budget breach now fails CI.

Calibration (#857, 2026-12-09): 3 consecutive green runs of the job on `main`, each with
3 cold boots (worst-of-3 per run):

| Run | Commit | Boot samples (ms) | Worst |
| --- | ------ | ----------------- | ----- |
| [48222818638](https://github.com/svg153/copilot-model-router/actions/runs/48222818638) | `1c29d66` | 59.3 / 50.8 / 51.5 | 59.3 ms |
| [48227437470](https://github.com/svg153/copilot-model-router/actions/runs/48227437470) | `3d9520b` | 91.2 / 72.0 / 71.3 | 91.2 ms |
| [48228835259](https://github.com/svg153/copilot-model-router/actions/runs/48228835259) | `b9eef76` | 84.4 / 72.6 / 67.7 | 84.4 ms |

Overall worst sample: **91.2 ms**. `DEFAULT_BUDGET_MS` was set to **2000 ms** — ~20x
headroom over the worst sample (mirroring the #544 gate's 2000 ms convention), so real
regressions (hundreds of ms) fail the gate while GitHub runner variance stays green.
Adjust with `STARTUP_BUDGET_MS` if runner behavior shifts; keep this table in sync.
The script is zero-dependency, so the job needs only checkout + node; the sync between
script, npm script, CI job and this section is machine-checked by
`model-router/test/startup-bench-policy.test.mjs`.

ES: `npm run bench:startup` (`scripts/startup-bench.mjs`, issue #840) mide el arranque en
frío completo del servidor tal y como lo experimenta una sesión: **process spawn → primer
HTTP 200 en `GET /data`** (el payload de benchmarks que carga cada sesión del canvas).
Arranca el `startServer()` real en un proceso hijo contra un `COPILOT_HOME` desechable
(el mismo aislamiento que el profiler de #309/#544), y `performance.now()` está anclado en
la creación del proceso, así que la medición incluye el arranque de node, la importación
del grafo de módulos, las etapas de boot y la atención de la primera petición. Complementa
al gate bloqueante `startup-perf-gate` (#544), que detiene el reloj en `listen()` y nunca
cubre la readiness post-listen.

Modelo de presupuesto (spec de la issue): un único **umbral blando, ajustable por env** vía
`STARTUP_BUDGET_MS` (ms; si falta o es inválido cae al constante `DEFAULT_BUDGET_MS`,
actualmente **2000** — calibrado en CI en la issue #857; ver los datos de calibración más
abajo). El bench ejecuta `--runs N` arranques en frío (default `STARTUP_BENCH_RUNS`, 3) y
falla con la medición **peor** — worst-of-N mantiene el gate honesto respecto a la latencia
de cola, como en #544. Los códigos de salida siguen la convención de #275: 0 dentro de
presupuesto, 1 breach de presupuesto o sonda de boot fallida, 2 error de uso. Las sondas del
proceso hijo están acotadas por un timeout de 60 s (la lección de #555: un boot estancado
falla rápido en vez de colgar el job).

CI: el job `startup-bench` de `.github/workflows/test.yml` ejecuta `npm run bench:startup`
en modo **bloqueante** — el `continue-on-error: true` de la fase de calibración se eliminó
en la issue #857 (la ruta de promoción de #789/#804/#429), así que un breach de presupuesto
ahora falla CI.

Calibración (#857, 2026-12-09): 3 corridas verdes consecutivas del job en `main`, cada una
con 3 arranques en frío (peor-de-3 por corrida):

| Run | Commit | Muestras de boot (ms) | Peor |
| --- | ------ | --------------------- | ---- |
| [48222818638](https://github.com/svg153/copilot-model-router/actions/runs/48222818638) | `1c29d66` | 59.3 / 50.8 / 51.5 | 59.3 ms |
| [48227437470](https://github.com/svg153/copilot-model-router/actions/runs/48227437470) | `3d9520b` | 91.2 / 72.0 / 71.3 | 91.2 ms |
| [48228835259](https://github.com/svg153/copilot-model-router/actions/runs/48228835259) | `b9eef76` | 84.4 / 72.6 / 67.7 | 84.4 ms |

Peor muestra global: **91.2 ms**. `DEFAULT_BUDGET_MS` se fijó en **2000 ms** — ~20x de
headroom sobre la peor muestra (espejando la convención de 2000 ms del gate #544), de modo
que las regresiones reales (cientos de ms) fallen el gate mientras la varianza de los
runners de GitHub se mantiene verde. Ajustable con `STARTUP_BUDGET_MS` si el comportamiento
de los runners cambia; mantener esta tabla sincronizada. El script es cero dependencias, así
que el job solo necesita checkout + node; la sincronía entre script, npm script, job de CI y
esta sección la comprueba `model-router/test/startup-bench-policy.test.mjs`.

## 15. Bounded retry for known-flaky e2e flows / Reintento acotado para flows e2e conocidamente inestables (issue #859)

EN: Windows CI has repeatedly hit transient **EPERM/EBUSY** on temp-file operations
(antivirus scans and search-indexer locks on the throwaway `COPILOT_HOME`), which forced
manual `gh run rerun` and blurred real regressions behind flakes. The e2e orchestrator
(`scripts/e2e.mjs`) now dispatches every flow through a bounded retry wrapper
(`scripts/e2e/retry.mjs`, `withFlakyRetry`) with the following hard contract:

- **Bounded**: at most **2 attempts** per flow (`MAX_ATTEMPTS`); the wrapper never loops.
- **Narrow signature**: a flow is retried ONLY when the error carries `EPERM`/`EBUSY`
  AND references one of this run's temp paths (the throwaway `COPILOT_HOME` or the OS
  temp dir). Assertion failures, other errnos (ENOENT/ENOSPC/EACCES/…) and errors on
  paths outside the temp dirs are **rethrown immediately** — a real regression can never
  be silently masked.
- **Visible**: every retry and the exhaustion itself log the attempt count
  (`e2e: flow "<name>" hit transient EPERM … (attempt 1/2) — retrying`), so persistent
  failures stay visible in the CI output; there is no silent quarantine.

The wrapper is NOT the #634 fs-fault seam retry: injected-failure tests arm one-shot
faults and must never be wrapped with `withFlakyRetry`. Coverage lives in
`model-router/test/e2e-flaky-retry.test.mjs`; the teardown resilience of #143
(`removeTempDir`/`retryTransientFs` in `model-router/test/suite-helpers.mjs`) is unchanged
and remains the only retry on the cleanup path.

ES: En CI de Windows hubo incidentes repetidos de **EPERM/EBUSY** transitorios en
operaciones sobre ficheros temporales (escaneos del antivirus y bloqueos del indexer de
búsqueda sobre el `COPILOT_HOME` desechable), que obligaban a un `gh run rerun` manual y
dibujaban regresiones reales sobre los flakes. El orquestador e2e (`scripts/e2e.mjs`)
ahora despacha cada flow a través de un wrapper de reintento acotado
(`scripts/e2e/retry.mjs`, `withFlakyRetry`) con este contrato estricto:

- **Acotado**: como máximo **2 intentos** por flow (`MAX_ATTEMPTS`); el wrapper nunca
  entra en bucle.
- **Firma estrecha**: un flow se reintenta SOLO cuando el error lleva `EPERM`/`EBUSY` Y
  referencia una de las rutas temporales de esta ejecución (el `COPILOT_HOME` desechable
  o el temp del SO). Los fallos de aserción, el resto de errnos (ENOENT/ENOSPC/EACCES/…)
  y los errores sobre rutas fuera de los temporales se **relanzan de inmediato** — una
  regresión real nunca puede quedar enmascarada silenciosamente.
- **Visible**: cada reintento y el agotamiento registran el contador de intentos
  (`e2e: flow "<name>" hit transient EPERM … (attempt 1/2) — retrying`), así que los
  fallos persistentes siguen visibles en la salida de CI; no hay cuarentena silenciosa.

El wrapper NO es el reintento del seam de fallos fs de #634: los tests de inyección arman
fallas one-shot y nunca deben envolverse con `withFlakyRetry`. La cobertura vive en
`model-router/test/e2e-flaky-retry.test.mjs`; la resiliencia de teardown de #143
(`removeTempDir`/`retryTransientFs` en `model-router/test/suite-helpers.mjs`) no cambia y
sigue siendo el único reintento en la ruta de limpieza.

## 16. Request-path latency budgets: routing-resolution and HTTP round-trip / Presupuestos de latencia de la ruta de petición: routing-resolution y round-trip HTTP (issue #880)

EN: `npm run bench:startup` (issue #880) now measures two **request-path** phases on top of
the #840 cold-start gate, both against a committed baseline in
`scripts/startup-bench.baseline.json`:

- **routing-resolution** — `normalizeRoutingModels()` (the heal path every routing read
  takes) over a synthetic routing document (4 roles + 24 subagents with bare pins like
  `plan`) and a bounded catalog (~162 models across 5 providers), `--resolve-iters` times
  (default `STARTUP_BENCH_RESOLVE_ITERS`, 100).
- **http-round-trip** — one full `POST /routers/save` + `POST /routers/apply` exchange over
  real HTTP against the in-process server (throwaway `COPILOT_HOME`, injected catalog),
  `--rt-iters` times (default `STARTUP_BENCH_RT_ITERS`, 5).

Budget model (revised after the #880 CI follow-up): the gated statistic is the **p95** of
each phase, and the two phases gate differently because their noise profiles differ:

- **routing-resolution → absolute p95 budget** (`--resolve-budget` /
  `STARTUP_RESOLVE_BUDGET_MS`, default **10 ms** ≈ 40× the worst observed p95). The phase
  is sub-millisecond and shared CI runners showed >2× run-to-run noise in a single gated
  run (attempts at 1.43×–2.57× of a win32-calibrated anchor), so a relative band cannot be
  deterministic there; the absolute budget still catches real algorithmic regressions
  (e.g. an accidental O(n²) on the heal path) while never flaking on runtime variance.
- **http-round-trip → asymmetric relative band** vs the committed baseline: degradation
  is strict at **±15%** (`--rel-threshold` / `STARTUP_BENCH_REL_THRESHOLD`,
  `DEFAULT_REL_THRESHOLD = 0.15`); an *improvement* only breaches below
  `anchor × (1 − band-floor)` (`--band-floor` / `STARTUP_BENCH_BAND_FLOOR`,
  `DEFAULT_BAND_FLOOR = 0.6` → breach line at 40% of the anchor). Evidence for the
  asymmetric floor (issue #899): 9 gated runs of the actual CI job (ubuntu-latest,
  node v22.23.5) measured httpRoundTrip p95 between 5.385 ms and 9.474 ms — a 1.76×
  hardware-variance span that a symmetric ±15% band would flag as false breaches on
  both edges (history: the pre-#899 WSL-calibrated 12.0 ms anchor made the fast end
  breach outright, run 48249272254 at 0.53×). The floor still catches dramatic
  speedups while keeping regressions strict.

**Baselines are strictly per-platform**: the baseline file maps
`platforms[process.platform] → { node, generatedAt, phases.httpRoundTrip.p95Ms }`, and the
gate compares only against the current platform's entry (a win32 anchor is meaningless on
linux CI). An uncalibrated platform exits 2 with a pointer to `--update-baseline`. Before
failing a band breach, the phase **re-measures up to `--retries` extra attempts** (default
`STARTUP_BENCH_RETRIES`, 2): best-of-N inside the limit passes, otherwise every attempt's
p95 is printed on stderr. Exit codes keep the #275 convention: 0 pass, 1 breach or
cold-start FAIL, 2 usage error (including a missing baseline or missing platform entry).

Modes and flags:

| Flag / env | Effect |
| ---------- | ------ |
| `--calibrate` | Measure both phases only (no cold boot, no gate) and print a parseable JSON report (samples + p95 per phase); exit 0. First step after any intentional request-path change. |
| `--update-baseline` | Recalibrate the **current platform's** entry in the committed baseline (cold boot must still pass first; other platform entries are preserved). Run on the gated runtime: node/OS variance between the CI runner and a dev machine easily exceeds the ±15% band. |
| `--no-gate` | Report p95 values without consulting the baseline. |
| `--baseline PATH` | Use a different baseline file. |
| `--resolve-iters` / `STARTUP_BENCH_RESOLVE_ITERS` | routing-resolution iterations (default 100). |
| `--rt-iters` / `STARTUP_BENCH_RT_ITERS` | save+apply round-trip iterations (default 5). |
| `--rel-threshold` / `STARTUP_BENCH_REL_THRESHOLD` | Degradation band for http-round-trip, e.g. `0.15` = ±15% (strict, both directions of degradation). |
| `--band-floor` / `STARTUP_BENCH_BAND_FLOOR` | Improvement floor for the http-round-trip band (default `0.6`): a run only breaches below `anchor × 0.4`. Must be `< 1`. |
| `--resolve-budget` / `STARTUP_RESOLVE_BUDGET_MS` | Absolute p95 ceiling for routing-resolution in ms (default 10). |
| `--retries` / `STARTUP_BENCH_RETRIES` | Extra measurement attempts before a breach fails (default 2; `0` disables retries). |

Calibration (per platform; linux recalibrated in #899, 2026-12-09):

- **win32** (node `v26.10.0`, local dev gate): generated with
  `node scripts/startup-bench.mjs --update-baseline`; http round-trip p95 ≈ **21.1 ms**
  (5 iters). No CI job gates win32, so the local runtime is the reference.
- **linux** (CI job runtime, ubuntu-latest, node `v22.23.5`): the anchor is **10.5 ms**,
  derived from the real runner — 9 gated runs of the `startup-bench` job itself
  (48249272254, 48250165862, 48251417818, 48256259066, 48256261564, 48256886101,
  48257165876, 48257950463, 48259148432) measured httpRoundTrip p95 **5.385–9.474 ms**
  (median 6.4 ms). The anchor sits at the geometric centre of the data-justified band
  [max ÷ 1.15 = 8.24 ms, min ÷ 0.4 = 13.46 ms]: degradation breaches above **12.075 ms**
  (27% above the observed max) and improvement only below **4.2 ms** (22% below the
  observed min), so ≥20% margin on both edges against the measured distribution.
  Strategy (issue #899): *per-platform/per-runtime baseline recalibrated with real
  runner variance data* — it replaces the earlier WSL node `v23.10.0` anchor
  (12.0 ms), which overestimated this runner by ~50–120% and would have masked a real
  ~35% CI regression. The entry carries `node: v22.23.5` matching the job's pinned
  node-version and a `note` field recording the run data; the alignment is
  machine-checked by `startup-bench-policy.test.mjs` (the linux `node` field must keep
  matching the workflow's pinned major). After an intentional request-path change, or
  a CI node-version bump, regenerate on the gated runtime with
  `node scripts/startup-bench.mjs --update-baseline`.

The baseline file, the `--calibrate` JSON contract, the gated healthy run, an artificial
breach in both gate modes (exit 1) and the missing-baseline usage error (exit 2) are
machine-checked by `model-router/test/startup-bench-policy.test.mjs`.

ES: `npm run bench:startup` (issue #880) ahora mide dos fases de la **ruta de petición**
encima del gate de arranque en frío de #840, ambas contra un baseline commiteado en
`scripts/startup-bench.baseline.json`:

- **routing-resolution** — `normalizeRoutingModels()` (la ruta de healing que toma toda
  lectura de routing) sobre un documento de routing sintético (4 roles + 24 subagentes con
  pins desnudos como `plan`) y un catálogo acotado (~162 modelos en 5 providers),
  `--resolve-iters` veces (default `STARTUP_BENCH_RESOLVE_ITERS`, 100).
- **http-round-trip** — un intercambio completo `POST /routers/save` +
  `POST /routers/apply` por HTTP real contra el servidor in-process (`COPILOT_HOME`
  desechable, catálogo inyectado), `--rt-iters` veces (default `STARTUP_BENCH_RT_ITERS`, 5).

Modelo de presupuesto (revisado tras el follow-up de CI de #880): la estadística gateada es
la **p95** de cada fase, y las dos fases gatean de forma distinta porque sus perfiles de
ruido son distintos:

- **routing-resolution → presupuesto absoluto de p95** (`--resolve-budget` /
  `STARTUP_RESOLVE_BUDGET_MS`, default **10 ms** ≈ 40× el peor p95 observado). La fase es
  subsimplemilsegundo y los runners compartidos de CI mostraron >2× de ruido entre corridas
  en una sola corrida gateada (intentos a 1.43×–2.57× de un ancla calibrada en win32), así
  que una banda relativa no puede ser determinista ahí; el presupuesto absoluto sí atrapa
  regresiones algorítmicas reales (p. ej. un O(n²) accidental en la ruta de healing) sin
  flakear por varianza de runtime.
- **http-round-trip → banda relativa asimétrica** vs el baseline commiteado: el
  deterioro es estricto al **±15%** (`--rel-threshold` / `STARTUP_BENCH_REL_THRESHOLD`,
  `DEFAULT_REL_THRESHOLD = 0.15`); una *mejora* solo hace breach por debajo de
  `ancla × (1 − band-floor)` (`--band-floor` / `STARTUP_BENCH_BAND_FLOOR`,
  `DEFAULT_BAND_FLOOR = 0.6` → línea de breach al 40% del ancla). Evidencia del piso
  asimétrico (issue #899): 9 corridas gateadas del job real de CI (ubuntu-latest,
  node v22.23.5) midieron p95 de httpRoundTrip entre 5.385 ms y 9.474 ms — un rango de
  varianza de hardware de 1.76× que una banda simétrica ±15% habría marcado como breach
  falso en ambos extremos (historial: el ancla pre-#899 calibrada en WSL, 12.0 ms, hizo
  breachear el extremo rápido de plano, run 48249272254 a 0.53×). El piso sigue
  atrapando speedups drásticos mientras el deterioro se mantiene estricto.

**Los baselines son estrictamente por plataforma**: el fichero mapea
`platforms[process.platform] → { node, generatedAt, phases.httpRoundTrip.p95Ms }` y el gate
compara solo contra la entrada de la plataforma actual (un ancla win32 no significa nada en
linux CI). Una plataforma sin calibrar sale con exit 2 y un puntero a `--update-baseline`.
Antes de fallar un breach de banda, la fase **vuelve a medir hasta `--retries` intentos
extra** (default `STARTUP_BENCH_RETRIES`, 2): best-of-N dentro del límite pasa; si no, se
imprimen en stderr el p95 de cada intento. Los códigos de salida mantienen la convención de
#275: 0 pass, 1 breach o FAIL de arranque en frío, 2 error de uso (incluido un baseline
ausente o una entrada de plataforma faltante).

Modos y flags:

| Flag / env | Efecto |
| ---------- | ------ |
| `--calibrate` | Mide solo las dos fases (sin cold boot, sin gate) e imprime un informe JSON parseable (muestras + p95 por fase); exit 0. Primer paso tras cualquier cambio intencional en la ruta de petición. |
| `--update-baseline` | Recalibra la entrada de la **plataforma actual** del baseline commiteado (el cold boot debe pasar primero; las entradas de otras plataformas se conservan). Ejecutar en el runtime gateado: la varianza node/SO entre el runner de CI y una máquina de dev supera con facilidad la banda ±15%. |
| `--no-gate` | Reporta los p95 sin consultar el baseline. |
| `--baseline PATH` | Usa otro fichero de baseline. |
| `--resolve-iters` / `STARTUP_BENCH_RESOLVE_ITERS` | Iteraciones de routing-resolution (default 100). |
| `--rt-iters` / `STARTUP_BENCH_RT_ITERS` | Iteraciones de round-trip save+apply (default 5). |
| `--rel-threshold` / `STARTUP_BENCH_REL_THRESHOLD` | Banda de deterioro para http-round-trip, p. ej. `0.15` = ±15% (estricta). |
| `--band-floor` / `STARTUP_BENCH_BAND_FLOOR` | Piso de mejora para la banda de http-round-trip (default `0.6`): una corrida solo hace breach por debajo de `ancla × 0.4`. Debe ser `< 1`. |
| `--resolve-budget` / `STARTUP_RESOLVE_BUDGET_MS` | Techo absoluto de p95 para routing-resolution en ms (default 10). |
| `--retries` / `STARTUP_BENCH_RETRIES` | Intentos de medición extra antes de que un breach falle (default 2; `0` desactiva reintentos). |

Calibración (por plataforma; linux recalibrada en #899, 2026-12-09):

- **win32** (node `v26.10.0`, gate local de dev): generada con
  `node scripts/startup-bench.mjs --update-baseline`; http round-trip p95 ≈ **21.1 ms**
  (5 iters). Ningún job de CI gatea win32, así que el runtime local es la referencia.
- **linux** (runtime del job de CI, ubuntu-latest, node `v22.23.5`): el ancla es
  **10.5 ms**, derivada del runner real — 9 corridas gateadas del propio job
  `startup-bench` (48249272254, 48250165862, 48251417818, 48256259066, 48256261564,
  48256886101, 48257165876, 48257950463, 48259148432) midieron p95 de httpRoundTrip
  **5.385–9.474 ms** (mediana 6.4 ms). El ancla se sitúa en el centro geométrico de la
  banda justificada por datos [máx ÷ 1.15 = 8.24 ms, mín ÷ 0.4 = 13.46 ms]: el
  deterioro hace breach por encima de **12.075 ms** (27% sobre el máximo observado) y la
  mejora solo por debajo de **4.2 ms** (22% bajo el mínimo observado), con ≥20% de
  margen en ambos extremos frente a la distribución medida. Estrategia (issue #899):
  *baseline por plataforma/runtime recalibrado con datos de varianza del runner real* —
  reemplaza a la ancla anterior de WSL node `v23.10.0` (12.0 ms), que sobreestimaba este
  runner en ~50–120% y habría enmascarado una regresión real de ~35% en CI. La entrada
  lleva `node: v22.23.5` haciendo match con el node-version fijado en el job y un campo
  `note` que registra los datos de las corridas; esta alineación la comprueba
  `startup-bench-policy.test.mjs` (el campo `node` de linux debe seguir haciendo match
  con el major fijado en el workflow). Tras un cambio intencional en la ruta de petición,
  o un bump del node-version de CI, regenerar en el runtime gateado con
  `node scripts/startup-bench.mjs --update-baseline`.

El fichero de baseline, el contrato JSON de `--calibrate`, la corrida healthy gateada, un
breach artificial en ambos modos de gate (exit 1) y el error de uso por baseline ausente
(exit 2) los comprueba `model-router/test/startup-bench-policy.test.mjs`.

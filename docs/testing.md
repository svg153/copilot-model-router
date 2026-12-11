# Local testing gates / Gates de pruebas locales

> Bilingual reference (ES/EN) split out of the README by issue #337 and out of `docs/testing-ci.md` by issue #923 into thematic docs: this file covers local testing — the commands every change must pass, the test seams, the README figure gates, the Node.js support policy and the timing budgets. What CI runs and the CI policies live in [`ci.md`](ci.md); the end-to-end suites and performance benches live in [`e2e.md`](e2e.md).
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337 y de `docs/testing-ci.md` por la issue #923 en docs temáticos: este fichero cubre las pruebas locales — los comandos que todo cambio debe pasar, los seams de test, los gates de cifras del README, la política de soporte de Node.js y los presupuestos de timing. Lo que ejecuta CI y las políticas de CI viven en [`ci.md`](ci.md); las tandas end-to-end y los benches de performance viven en [`e2e.md`](e2e.md).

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
follow the timing-budget policy in section 4.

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

Los tests que dependen de timers reales (timeouts, inactividad, drips, debounce) deben seguir la política de presupuestos de timing de la sección 4.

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

## 3. Node.js support policy / Política de soporte de Node.js

EN: CI tests the last two Node.js LTS majors — currently 22 and 24 — via the matrix in `.github/workflows/test.yml` (`node: ["22", "24"]`), on both ubuntu-latest and windows-latest. `engines` in `package.json` requires `>=22`: Node 20 reached end-of-life on 2026-04-30 and is no longer tested (#416). The coverage regression gate runs on a single matrix leg (ubuntu-latest, Node 22, see the coverage gate in `docs/ci.md`) so the coverage rerun does not multiply the job cost; since #429 a dedicated `coverage-node-gate` job also gates the Node 26 coverage on ubuntu (same gate in `docs/ci.md`). If a Node 24 leg fails because of a real incompatibility, the documented fallback is to keep the matrix at `["22"]` until the incompatibility is fixed, and note the reason in the PR. Since #738 the repo root ships a `.nvmrc` pinning Node 22 (the version the main CI jobs run on): run `nvm use` (or `fnm` / `volta` / `nvm-windows` on Windows) before local development to avoid dev↔CI runtime drift. The `engines.node` field stays advisory (`>=22`) so Node 26 users are not blocked.

ES: CI prueba los dos últimos majors LTS de Node.js — actualmente 22 y 24 — mediante el matrix de `.github/workflows/test.yml` (`node: ["22", "24"]`), tanto en ubuntu-latest como en windows-latest. `engines` en `package.json` requiere `>=22`: Node 20 alcanzó su fin de vida el 2026-04-30 y ya no se prueba (#416). El gate de cobertura de no-regresión se ejecuta en una sola pierna del matrix (ubuntu-latest, Node 22, ver el gate de cobertura en `docs/ci.md`) para que la rerun de cobertura no multiplique el coste del job; desde #429 un job dedicado `coverage-node-gate` también gatea la cobertura en Node 26 sobre ubuntu (mismo gate en `docs/ci.md`). Si una pierna de Node 24 falla por una incompatibilidad real, el fallback documentado es dejar el matrix en `["22"]` hasta corregir la incompatibilidad, anotando el motivo en el PR. Desde #738 la raíz del repo incluye un `.nvmrc` que fija Node 22 (la versión sobre la que corren los jobs principales de CI): ejecuta `nvm use` (o `fnm` / `volta` / `nvm-windows` en Windows) antes del desarrollo local para evitar drift de runtime dev↔CI. El campo `engines.node` sigue siendo advisory (`>=22`) para no bloquear a quien usa Node 26.

## 4. Timing-sensitive tests (budget policy) / Tests sensibles a timers (política de presupuestos)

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

## 5. Hermetic installer cleanup tests / Tests herméticos de limpieza del instalador

EN: `model-router/test/install-temp-cleanup.test.mjs` guards the issue #958
guarantee that `install.ps1` removes its `%TEMP%` download directory on every
exit path. Since issue #976 the behavioral layer is hermetic: it makes zero
network calls and runs the tests sequentially. Instead of driving the real
installer against a live download (the old shape 404-ed against a nonexistent
repo and could flake without network access), the test creates a real temp
directory in `os.tmpdir()` named with the installer's convention, executes the
actual `Remove-Item` cleanup statement extracted from `install.ps1`'s
`finally` block against it inside a simulated try/finally — once with a thrown
"download failure" and once on the success path — and asserts that no
`model-router-install-*` residue survives and that the temp folder root stays
intact. Every simulated directory carries a unique per-run token
(`pid-timestamp`), so parallel suite files can never pollute the before/after
comparison. The only network-free dependency is `pwsh` (skipped when absent,
like `install-backup-restore`). `install-backup-restore.test.mjs` remains the
only test that drives the real `install.ps1` end to end (see `docs/ci.md`).

ES: `model-router/test/install-temp-cleanup.test.mjs` protege la garantía de
la issue #958 de que `install.ps1` elimina su directorio de descarga en
`%TEMP%` en toda ruta de salida. Desde la issue #976 la capa comportamental
es hermética: cero llamadas de red y los tests se ejecutan en secuencia. En
vez de arrancar el instalador real contra una descarga en vivo (la forma
antigua daba 404 contra un repo inexistente y podía flaquear sin acceso a
red), el test crea un directorio temporal real en `os.tmpdir()` con el
nombre de convención del instalador, ejecuta sobre él la sentencia real
`Remove-Item` de limpieza extraída del bloque `finally` de `install.ps1`
dentro de un try/finally simulado — una vez con un "fallo de descarga"
lanzada y una vez en la ruta de éxito — y comprueba que no sobrevive ningún
residuo `model-router-install-*` y que la raíz de la carpeta temporal queda
intacta. Cada directorio simulado lleva un token único por corrida
(`pid-timestamp`), de modo que ficheros de la suite que corren en paralelo
nunca pueden contaminar la comparación antes/después. La única dependencia
sin red es `pwsh` (se omite si no está, igual que `install-backup-restore`).
`install-backup-restore.test.mjs` sigue siendo el único test que arranca el
auténtico `install.ps1` de punta a punta (ver `docs/ci.md`).

## 6. Declarative skip reasons / Motivos de skip declarados (issue #978)

EN: Every skipped test MUST carry a textual reason. The convention is
node:test's native `{ skip: 'reason' }` option: the string explains *why* the
test is skipped and *which platform or environment* it requires (e.g.
`REPO_ONLY_SKIP` names the repo-only script that is absent in an installed
copy; the pwsh suites name `pwsh (PowerShell 7)`; the signal-death test in
`test-runner-scripts.test.mjs` names the Windows TerminateProcess limitation).
Never use a bare `skip: true` — an undeclared skip is still surfaced, but
flagged with an explicit `(no reason declared ...)` marker in the summary.

`npm test` runs the suite with a custom test reporter
(`scripts/lib/skip-summary-reporter.mjs`) alongside the default `spec`
reporter, and appends a declarative block at the end of the run:

```text
SKIPPED TESTS (n):
  - model-router/test/<file>.test.mjs > <test name>: <declared reason>
```

so `skipped N` in the counts is never opaque again: every skip is listed with
its file, name and reason. The helper and its wiring are guarded by
`model-router/test/skip-summary-reporter.test.mjs`.

ES: Todo test omitido (skipped) DEBE llevar un motivo textual. La convención
es la opción nativa de node:test `{ skip: 'reason' }`: el string explica
*por qué* se omite el test y *qué plataforma o entorno* requiere (p. ej.
`REPO_ONLY_SKIP` nombra el script repo-only ausente en una copia instalada;
las suites de pwsh nombran `pwsh (PowerShell 7)`; el test de muerte por señal
en `test-runner-scripts.test.mjs` nombra la limitación TerminateProcess de
Windows). Nunca usar un `skip: true` pelado — un skip sin motivo declarado
sigue apareciendo, pero marcado con el marcador explícito
`(no reason declared ...)` en el resumen.

`npm test` ejecuta la suite con un test reporter propio
(`scripts/lib/skip-summary-reporter.mjs`) junto al reporter `spec` por
defecto, y añade al final de la corrida un bloque declarativo:

```text
SKIPPED TESTS (n):
  - model-router/test/<fichero>.test.mjs > <nombre del test>: <motivo declarado>
```

así que el `skipped N` de los conteos deja de ser opaco: cada skip queda
listado con su fichero, nombre y motivo. El helper y su cableado están
protegidos por `model-router/test/skip-summary-reporter.test.mjs`.

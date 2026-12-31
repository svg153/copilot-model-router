# End-to-end suites and performance benches / Tandas end-to-end y benches de performance

> Bilingual reference (ES/EN) split out of the README by issue #337 and out of `docs/testing-ci.md` by issue #923 into thematic docs: this file covers the end-to-end and performance gates — the renderer flows bench, the server hot-paths and cold-start benches, the bounded retry for known-flaky e2e flows and the request-path latency budgets. Local testing lives in [`testing.md`](testing.md); what CI runs and the CI policies live in [`ci.md`](ci.md).
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337 y de `docs/testing-ci.md` por la issue #923 en docs temáticos: este fichero cubre los gates end-to-end y de performance — el bench de los flows del renderer, los benches de hot-paths y de arranque en frío del servidor, el reintento acotado para flows e2e conocidamente inestables y los presupuestos de latencia de la ruta de petición. Las pruebas locales viven en [`testing.md`](testing.md); lo que ejecuta CI y las políticas de CI viven en [`ci.md`](ci.md).

---

## 1. Renderer flows performance bench / Bench de performance de los flows del renderer (issue #789)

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
took from #414 to #429, docs/ci.md section 2).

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
cobertura de #414 a #429, docs/ci.md sección 2).

## 2. Server hot-paths performance bench / Bench de performance de los hot-paths del servidor (issue #804)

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
across 3+ runs (section 1).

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
Elimina esa clave cuando el job sea estable en 3+ corridas (sección 1).

## 3. Server cold-start bench / Bench del arranque en frío del servidor (issue #840)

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

## 4. Bounded retry for known-flaky e2e flows / Reintento acotado para flows e2e conocidamente inestables (issue #859)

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

## 5. Request-path latency budgets: routing-resolution and HTTP round-trip / Presupuestos de latencia de la ruta de petición: routing-resolution y round-trip HTTP (issue #880)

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

## 6. Conflict-guard and undo-chain e2e: 412/ClientError and multi-step undo/redo / E2E del guard de conflicto y de la cadena undo/redo: 412/ClientError y cadenas multi-undo (issue #977)

EN: `model-router/test/e2e-conflict-undo.test.mjs` walks, against the **real** loopback
server (throwaway `COPILOT_HOME`, injected catalog, no network mocks), the two flows no
other e2e suite covered end to end:

- **Stale-revision conflict between two separate server processes**: client A (server
  process 1) lands a `/routers/save` and a `/routing` write; client B (server process 2,
  its own token, same `COPILOT_HOME`) retries with its pre-write revision fingerprint and
  must receive the curated **412 ClientError manifest** — `code: "revision-conflict"`, the
  shared neutral wire text (`REVISION_CONFLICT_ERROR`), the current state for rebase
  (`routers` / `routing`) and the live revision — with `cache-control: no-store`, no echo
  of either token and no filesystem path leak. The refusal writes nothing, and B recovers
  by rebasing on the fresh revision the 412 itself carried.
- **Multi-step undo/redo chains with intermediate state pinned at every step**: a ≥3-step
  `/routers/undo` walk over the snapshot stack (v3 → v2 → v1 → pre-chain, verified on disk
  and in the HTTP list after each pop, ending in the `no-undo-snapshot`/`undo-noop`
  ClientError 400 when the stack is exhausted) plus the `/routing` backup-swap chain where
  a repeated undo is the redo (undo → previous state, undo → replayed state, undo →
  previous again), each step verified in the response payload and on disk, and the
  `no-undo-backup` ClientError 400 detail when the backup is gone.

The file runs inside `npm test` (the `model-router/test/**/*.test.mjs` glob) and therefore
in CI; it is kept out of `scripts/e2e.mjs` so the in-process assertions survive CI runs
like `e2e-lifecycle.test.mjs`. No `innerHTML`: the renderer is exercised only through its
endpoints, per the issue spec.

ES: `model-router/test/e2e-conflict-undo.test.mjs` recorre, contra el servidor loopback
**real** (`COPILOT_HOME` desechable, catálogo inyectado, sin mocks de red), los dos flows
que ningún otro e2e cubría de punta a punta:

- **Conflicto de revisión obsoleta entre dos procesos de servidor distintos**: el cliente
  A (proceso de servidor 1) aterriza un `/routers/save` y un write de `/routing`; el
  cliente B (proceso de servidor 2, su propio token, mismo `COPILOT_HOME`) reintenta con
  su fingerprint de revisión previo al write y debe recibir el **manifiesto 412 ClientError**
  curado — `code: "revision-conflict"`, el texto neutro compartido (`REVISION_CONFLICT_ERROR`),
  el estado actual para rebase (`routers` / `routing`) y la revisión viva — con
  `cache-control: no-store`, sin eco de ninguno de los dos tokens y sin fuga de rutas del
  filesystem. El rechazo no escribe nada, y B se recupera rebasando sobre la revisión
  fresca que el propio 412 le devolvió.
- **Cadenas undo/redo multi-paso con estado intermedio verificado en cada paso**: un walk
  `/routers/undo` de ≥3 pasos sobre la pila de snapshots (v3 → v2 → v1 → previo a la
  cadena, verificado en disco y en la lista HTTP tras cada pop, terminando en el ClientError
  400 `no-undo-snapshot`/`undo-noop` al agotar la pila) más la cadena de `/routing` sobre
  el swap de backup, donde un undo repetido es el redo (undo → estado previo, undo → estado
  reaplicado, undo → previo otra vez), cada paso verificado en el payload y en disco, y el
  detalle ClientError 400 `no-undo-backup` cuando el backup desaparece.

El fichero corre dentro de `npm test` (glob `model-router/test/**/*.test.mjs`) y por tanto
en CI; se mantiene fuera de `scripts/e2e.mjs` para que las aserciones in-process sobrevivan
las corridas de CI, igual que `e2e-lifecycle.test.mjs`. Sin `innerHTML`: el renderer se
ejercita solo vía sus endpoints, según la spec de la issue.

## 7. Lazy panel chunks e2e: chunk download and queued apply / E2E de los chunks lazy de paneles: descarga de chunk y apply encolado (issue #997)

EN: model-router/test/e2e-lazy-panels.test.mjs walks the lazy-panel-chunk flow (#942,
#981) against the **real** loopback server (throwaway COPILOT_HOME, injected catalog,
no network mocks), covering both halves of the issue:

- **HTTP half**: every allowlisted chunk (/panels/health.js … /panels/routers.js)
  responds **200** with `content-type: text/javascript`, `cache-control: no-store` and
  a stable marker from its renderer (e.g. `doApplyRouter` for the routers panel), with no
  token echo and no filesystem path leak. Anything outside the allowlist (invented names,
  case variants, prefix collisions, encoded traversal, wrong extensions) receives the
  curated **404** `{code: "not-found"}` with the same no-leak/no-store guarantees, and
  the server logs zero internal errors across the whole flow.
- **Renderer half** (model-router/test/renderer-flows/panels-queued-apply.test.mjs):
  `Ctrl+Enter` while the routers chunk has not landed **queues** the apply
  (`panelChunks.routers.queue`), injects the `<script src="/panels/routers.js">` into
  `document.head` exactly once, and writes nothing to the server. A second `Ctrl+Enter`
  grows the queue without duplicating the injection. When the chunk lands (`load`), the
  queue **flushes** and the queued apply completes through the real preview endpoint
  (`/routers/apply-preview`) up to the confirmation modal — still no POST until the user
  confirms. A failed chunk keeps its queue and the next `Ctrl+Enter` retries the
  injection.

Both files run inside `npm test` (globs `model-router/test/**/*.test.mjs` and
`model-router/test/renderer-flows/*.test.mjs`), so they execute in CI like the rest of
the suite.

ES: `model-router/test/e2e-lazy-panels.test.mjs` recorre, contra el servidor loopback
**real** (`COPILOT_HOME` desechable, catálogo inyectado, sin mocks de red), el flujo de
chunks lazy de paneles (#942, #981), cubriendo las dos mitades de la issue:

- **Mitad HTTP**: cada chunk del allowlist (`/panels/health.js` …
  `/panels/routers.js`) responde **200** con `content-type: text/javascript`,
  `cache-control: no-store` y un marcador estable de su renderer (p. ej.
  `doApplyRouter` en el panel de routers), sin eco del token ni fuga de rutas del
  filesystem. Todo lo que queda fuera del allowlist (nombres inventados, variantes de
  mayúsculas, colisión de prefijo, traversal codificado, extensiones erróneas) recibe el
  **404** curado `{code: "not-found"}` con las mismas garantías de no-fuga/no-store, y el
  servidor no registra ningún error interno en todo el flujo.
- **Mitad renderer** (`model-router/test/renderer-flows/panels-queued-apply.test.mjs`):
  `Ctrl+Enter` con el chunk de routers todavía sin aterriza **enciola** el apply
  (`panelChunks.routers.queue`), inyecta el `<script src="/panels/routers.js">` en
  `document.head` una sola vez y no escribe nada en el servidor. Un segundo
  `Ctrl+Enter` crece la cola sin duplicar la inyección. Cuando el chunk aterriza
  (`load`), la cola se **vacía** (flush) y el apply encolado se completa vía el endpoint
  real de preview (`/routers/apply-preview`) hasta el modal de confirmación — sigue sin
  haber POST hasta que el usuario confirma. Un chunk en error conserva su cola y el
  siguiente `Ctrl+Enter` reintenta la inyección.

Ambos ficheros corren dentro de `npm test` (glob
`model-router/test/**/*.test.mjs` y `model-router/test/renderer-flows/*.test.mjs`), por
lo que se ejecutan en CI como el resto de la suite.

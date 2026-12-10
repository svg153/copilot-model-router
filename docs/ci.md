# CI gates and policies / Gates y políticas de CI

> Bilingual reference (ES/EN) split out of the README by issue #337 and out of `docs/testing-ci.md` by issue #923 into thematic docs: this file covers what CI runs and the CI policies — test coverage floors, the release trigger, GitHub Actions pinning, the dependency audit, the server startup performance gate and the workflow YAML validation. Local testing lives in [`testing.md`](testing.md); the end-to-end suites and performance benches live in [`e2e.md`](e2e.md).
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337 y de `docs/testing-ci.md` por la issue #923 en docs temáticos: este fichero cubre qué ejecuta CI y las políticas de CI — los pisos de cobertura de tests, el disparo de releases, el pin de GitHub Actions, la auditoría de dependencias, el gate de performance de arranque del servidor y la validación YAML de workflows. Las pruebas locales viven en [`testing.md`](testing.md); las tandas end-to-end y los benches de performance viven en [`e2e.md`](e2e.md).

---

## 1. What CI runs / Qué ejecuta CI

`.github/workflows/test.yml` runs, in order: `node scripts/smoke.mjs`, `node scripts/test-packaging.mjs`, `node scripts/build-data.mjs --verify`, both README gates, `node scripts/check-docs-commands.mjs`, `node scripts/check-docs-parity.mjs` (ES/EN heading parity of the bilingual docs, issue #939), `npm run goldens:check`, `npm run goldens:guard` (the byte-exact companion gate of issue #922), `node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"` (the same command as `npm test`), `npm run e2e`, `npm run e2e:errors`, `npm run e2e:renderer` and `node scripts/check-release-integrity.mjs`. The `lint` job additionally runs the dependency audit gate `npm run audit` (`npm audit --audit-level=high`, issue #542, section 5 below). A dedicated `startup-perf-gate` job runs the server startup performance gate `npm run profile:startup:gate` (issue #544, section 6 below): worst-of-3 cold boots must stay under the documented budget or the build fails. The coverage regression gate (issues #374 + #403, section 2 below) also runs, pinned to the ubuntu + Node 22 leg, and fails the build when coverage drops below the documented floors. A dedicated `coverage-node-gate` job additionally runs the same coverage script on Node 26 and, since #429, is **blocking**: a regression on that runtime fails the build. A dedicated `install-backup-restore` job (issue #605) runs `model-router/test/install-backup-restore.test.mjs` on windows-latest: it drives the real `install.ps1` against a throwaway `COPILOT_HOME` — never the user's real tree or the browser registration — and asserts a saved `routing.json` is restored byte-for-byte across a reinstall; the same file also runs inside the `test` matrix on ubuntu-latest, so install.ps1's platform-neutral path handling is verified on both OS. A dedicated `workflow-yaml-gate` job (issue #660, section 7 below) parses every `.github/workflows/*.yml` with js-yaml in strict mode and fails the build on duplicate keys or invalid syntax before merge. Historical note: it started as the informational `coverage-node-info` job (#414), gained visible failure diagnostics in #425, and was promoted to a gate in #429 after stable three-run measurements (section 2 below).

`.github/workflows/test.yml` ejecuta, en orden: `node scripts/smoke.mjs`, `node scripts/test-packaging.mjs`, `node scripts/build-data.mjs --verify`, ambos gates del README, `node scripts/check-docs-commands.mjs`, `node scripts/check-docs-parity.mjs` (paridad ES/EN de encabezados de los docs bilingües, issue #939), `npm run goldens:check`, `npm run goldens:guard` (el gate compañero byte-exacto de la issue #922), `node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"` (el mismo comando que `npm test`), `npm run e2e`, `npm run e2e:errors`, `npm run e2e:renderer` y `node scripts/check-release-integrity.mjs`. También corre el gate de cobertura (issues #374 + #403, sección 2 más abajo), fijado a la pierna ubuntu + Node 22, y falla el build cuando la cobertura cae por debajo de los pisos documentados. Un job dedicado `startup-perf-gate` ejecuta el gate de performance de arranque del servidor `npm run profile:startup:gate` (issue #544, sección 6 más abajo): la peor de 3 corridas de cold boot debe quedarse bajo el presupuesto documentado o el build falla. Un job dedicado `coverage-node-gate` ejecuta además el mismo script de cobertura sobre Node 26 y, desde #429, es **bloqueante**: una regresión en ese runtime falla el build. Un job dedicado `install-backup-restore` (issue #605) ejecuta `model-router/test/install-backup-restore.test.mjs` en windows-latest: arranca el auténtico `install.ps1` contra un `COPILOT_HOME` desechable — nunca el árbol real del usuario ni el registro del navegador — y comprueba que un `routing.json` guardado se restaura byte a byte tras una reinstalación; el mismo fichero también se ejecuta dentro del matrix `test` en ubuntu-latest, así que el manejo de rutas neutral entre plataformas de install.ps1 se verifica en ambos SO. Un job dedicado `workflow-yaml-gate` (issue #660, sección 7 más abajo) parsea todos los `.github/workflows/*.yml` con js-yaml en modo estricto y falla el build ante duplicate keys o sintaxis inválida antes del merge. Nota histórica: nació como el job informativo `coverage-node-info` (#414), ganó diagnósticos de fallo visibles en #425 y fue promovido a gate en #429 tras mediciones estables de tres corridas (sección 2 más abajo).

## 2. Test coverage (regression gate) / Cobertura de tests (gate de no-regresión)

EN: `npm run test:coverage` (`node --test --experimental-test-coverage "model-router/test/**/*.test.mjs"`) runs the same unit suite as `npm test` but prints the per-file coverage summary — line, branch, function and statement percentages for every module under `model-router/`. The suite is passed as an explicit glob because Node 22 treats a bare directory argument as an entry module when combined with `--experimental-test-coverage` (MODULE_NOT_FOUND). **The script requires Node >= 21**: only Node 21+ expands the quoted glob, and since #412 `npm run test:coverage` runs `node scripts/check-coverage-node.mjs` first, which exits with a clear "use Node 22+" error on Node 20 instead of a confusing MODULE_NOT_FOUND (the CI gate is unaffected — it is pinned to ubuntu-latest + Node 22). Since #403 the coverage is also a **regression gate**: `npm run test:coverage:check` (`node scripts/check-coverage.mjs`) runs the same suite, parses the "all files" summary and fails when the metrics drop below the documented floors. The CI step in `.github/workflows/test.yml` runs this check on one matrix leg (ubuntu-latest, Node 22) so the rerun does not multiply the job cost. The floors are **lines 91%, branches 85%, functions 84%** — measured 95.32 / 90.43 / 92.42 on Node 22 and 90.67 / 86.93 / 85.28 on Node 26 (2026-12, #403); #590 re-measured after the round-18 tests (d5-d7) landed at 92.26 / 86.78 / 86.86 on Node 26 and raised lines 88→90 and functions 82→84, keeping the ~2-point cushion against the lower Node reading so a different Node minor in CI cannot flap the gate. Branches stayed at 84 through round 18 because those tests did not raise branch coverage (86.78 − 85 = 1.78 pts of margin would fall below the cushion). #619 re-measured after the round-19 tests landed at 92.28 / 86.98 / 86.74 on Node 26 (2026-12): the branch margin over the floor of 84 was +2.98 pts, clearing the ≥2-point-margin rule, so branches was raised 84→85 (post-raise margin 1.98 pts, still passing the blocking Node 26 gate). #860 re-measured on origin/main (b9eef76, rounds 20–33 tests landed) at **93.28 / 87.84–87.86 / 85.32** on Node 26 (2026-12, two local runs, ~zero variance) and applied the ratchet rule below: lines was raised 90→91 (post-raise margin +2.28 pts); branches stays 85 (87.84 − 2 = 85.84 truncates to 85, margin +2.84 pts); functions stays 84 because measured functions coverage regressed since #619 (86.74 → 85.32, margin +1.32 pts is below the 2pt cushion — the #633 low-margin warning already flags it). **Ratchet rule (#860):** a static floor freezes growth, so every deliberate re-measurement (release or round) must raise each floor to floor(measured − 2 pts) per metric and must **never** lower one; a metric whose measured coverage cannot hold the 2pt cushion keeps its current floor and stays visible via the #633 low-margin warning until tests restore the margin. Update `THRESHOLDS`, the script header, this section (EN+ES) and `model-router/test/coverage-policy.test.mjs` together. To raise or lower a floor deliberately, update `THRESHOLDS` in `scripts/check-coverage.mjs` and this section together; `--lines/--branches/--functions` CLI flags allow a temporary override for one run. Since #414 the script also logs the **margin** (measured − floor, in points) per metric, and a dedicated job runs the same script on Node 26 outside the matrix, so its incremental CI cost is a single extra Linux job with one coverage run — no matrix expansion — while making drift on the newest runtime visible early in the logs. Historical note: that leg started as the informational `coverage-node-info` job with job-level `continue-on-error: true`; #425 added a visible `::warning::` annotation and a GitHub Step Summary entry on failure so a degradation could not go unnoticed; and #429 promoted it to the **blocking** `coverage-node-gate` job — a regression on Node 26 now fails the build (measurement data below).

**Node 26 decision data / Datos de la decisión Node 26 (#429).** Three CI runs on 2026-12-06 (`workflow_dispatch` on the `dispatch-429-a/b/c` refs — [run 1](https://github.com/svg153/copilot-model-router/actions/runs/47608523250), [run 2](https://github.com/svg153/copilot-model-router/actions/runs/47608526281), [run 3](https://github.com/svg153/copilot-model-router/actions/runs/47608530167)) measured the ubuntu runner's `coverage-node-info` leg at **lines 90.52% / branches 86.14% / functions 85.71%** in all three runs (zero variance; margins +2.52 / +2.14 / +3.71 points over the floors). Three supplementary local runs on Node v26.10.0 (Windows) measured 90.56 / 86.29–86.33 / 85.71 with the same margins. Every metric stayed stably above the floors, so per the issue's decision rule the informational leg was **promoted to the gate**: the job is now `coverage-node-gate`, runs `scripts/check-coverage.mjs` on Node 26 without `continue-on-error`, and blocks the build on a regression. Floors at the time (88/84/82; 90/85/84 after #624/#631; 91/85/84 after the #860 ratchet), the matrix (`["22","24"]`) and `engines` are unchanged; the #425 step stays as a failure diagnostic (now a Step Summary entry instead of a "CI stays green" warning).

> **Policy marker (#429)**: `coverage-node-gate` is **blocking** (the job must not set `continue-on-error`); floors are lines 91 / branches 85 / functions 84. This line is machine-checked against `.github/workflows/test.yml` by `model-router/test/coverage-policy.test.mjs` — update both together.

**Node 22 gate hardening (#469).** #469 hardened `scripts/check-coverage.mjs` against a runtime fragility that once turned the coverage gate red for a non-coverage reason. Root cause (reproduced locally, see PR for #458): on Node 22, `node --test` can run a file's top-level `after()` hook **before** its registered tests when the file mixes a top-level `await import()` with hook registration (fixed in later Node releases). In `pin-validation.test.mjs` that early `after()` called `setDefaultCatalogLoader(null)`, so `detectedCatalog()` returned an empty catalog, `saveRouting`/`loadRouting` pin healing and pin validation became no-ops, and the pin-healing tests failed — on Node 22 while passing on Node 24. `check-coverage.mjs` surfaced that suite failure as an opaque "the test suite itself failed" gate error. The #458 fix isolated the persistence tests in `describe()` with a `beforeEach` that re-arms the catalog loader; #469 adds the durable guard so the class of failure stays covered and cannot be misread: the gate now (1) runs a **preflight probe** of `model-router/test/pin-validation.test.mjs` alone before the coverage run, so the pin-healing fragility is diagnosed up front instead of hiding inside a full-suite failure; (2) emits a targeted **failure hint** naming the #458/#469 hook-ordering diagnosis when the failing output contains pin/healing failures on Node 22 or older; (3) **validates the parsed measurement** — a `NaN` or out-of-range reading (e.g. a changed summary format) exits with a clear error instead of passing silently, since `NaN < floor` is false — and validates CLI floor overrides against the 0–100 range. Floors at the time (88/84/82; 90/85/84 after #624/#631; 91/85/84 after the #860 ratchet), the matrix and `engines` are unchanged; the reproduced case, the parsing/floor/diagnostic helpers and the floors are machine-checked by `model-router/test/coverage-policy.test.mjs`.

**Endurecimiento del gate en Node 22 (#469).** #469 endureció `scripts/check-coverage.mjs` frente a una fragilidad del runtime que dejó el gate de cobertura en rojo por una causa no relacionada con la cobertura. Causa raíz (reproducida localmente, ver PR de #458): en Node 22, `node --test` puede ejecutar el hook `after()` de nivel superior de un fichero **antes** de sus tests registrados cuando el fichero mezcla un `await import()` de nivel superior con el registro de hooks (corregido en versiones posteriores de Node). En `pin-validation.test.mjs` ese `after()` temprano llamaba a `setDefaultCatalogLoader(null)`, así que `detectedCatalog()` devolvía un catálogo vacío, el pin healing y la validación de pins de `saveRouting`/`loadRouting` se volvían no-ops, y los tests de pin healing fallaban — en Node 22 pasando en Node 24. `check-coverage.mjs` mostraba ese fallo de suite como un error opaco "the test suite itself failed". El fix de #458 aisló los tests de persistencia en `describe()` con un `beforeEach` que re-arma el loader del catálogo; #469 añade el guard duradero para que esta clase de fallo siga cubierta y no se malinterprete: el gate ahora (1) ejecuta un **preflight probe** de `model-router/test/pin-validation.test.mjs` solo, antes de la corrida de cobertura, para diagnosticar la fragilidad de pin healing por adelantado en lugar de esconderla dentro de un fallo de suite completa; (2) emite un **hint de fallo** dirigido que nombra el diagnóstico hook-ordering de #458/#469 cuando la salida con fallos contiene fallos de pin/healing en Node 22 o anterior; (3) **valida la medida parseada** — una lectura `NaN` o fuera de rango (p. ej. un formato de resumen cambiado) sale con un error claro en vez de pasar en silencio, dado que `NaN < floor` es falso — y valida los overrides de pisos por CLI contra el rango 0–100. Los pisos en ese momento (88/84/82; 90/85/84 tras #624/#631; 91/85/84 tras el ratchet de #860), el matrix y `engines` siguen sin cambios; el caso reproducido, los helpers de parseo/pisos/diagnóstico y los pisos están machine-checked por `model-router/test/coverage-policy.test.mjs`.

ES: `npm run test:coverage` (`node --test --experimental-test-coverage "model-router/test/**/*.test.mjs"`) ejecuta la misma suite unitaria que `npm test` pero imprime el resumen de cobertura por fichero — porcentajes de líneas, ramas, funciones y sentencias para cada módulo de `model-router/`. La suite se pasa como glob explícito porque Node 22 trata un directorio como módulo de entrada (MODULE_NOT_FOUND) al combinarse con `--experimental-test-coverage`. **El script requiere Node >= 21**: solo Node 21+ expande el glob entrecomillado, y desde #412 `npm run test:coverage` ejecuta primero `node scripts/check-coverage-node.mjs`, que en Node 20 sale con un error claro "usa Node 22+" en lugar del confuso MODULE_NOT_FOUND (el gate de CI no se ve afectado — está fijado a ubuntu-latest + Node 22). Desde #403 la cobertura es además un **gate de no-regresión**: `npm run test:coverage:check` (`node scripts/check-coverage.mjs`) ejecuta la misma suite, parsea el resumen de "all files" y falla cuando las métricas caen por debajo de los pisos documentados. El paso de CI en `.github/workflows/test.yml` ejecuta este check en una pierna del matrix (ubuntu-latest, Node 22) para que la rerun no multiplique el coste del job. Los pisos son **líneas 91%, ramas 85%, funciones 84%** — medidos 95.32 / 90.43 / 92.42 en Node 22 y 90.67 / 86.93 / 85.28 en Node 26 (2026-12, #403); #590 volvió a medir tras aterrizar las pruebas del round 18 (d5-d7): 92.26 / 86.78 / 86.86 en Node 26, y subió líneas 88→90 y funciones 82→84 manteniendo el colchón de ~2 puntos frente a la lectura más baja de Node para que un minor distinto de Node en CI no haga flaquear el gate. Ramas se quedó en 84 durante el round 18 porque esas pruebas no subieron la cobertura de ramas (86.78 − 85 = 1.78 pts de margen quedaría por debajo del colchón). #619 volvió a medir tras aterrizar las pruebas del round 19: 92.28 / 86.98 / 86.74 en Node 26 (2026-12) — el margen de ramas sobre el piso de 84 era +2.98 pts, superando la regla de ≥2 puntos de margen, así que ramas subió 84→85 (margen tras la subida de 1.98 pts, sigue pasando el gate bloqueante de Node 26). #860 volvió a medir sobre origin/main (b9eef76, con las pruebas de los rounds 20–33 ya aterrizadas) y dio **93.28 / 87.84–87.86 / 85.32** en Node 26 (2026-12, dos corridas locales, varianza ~cero), aplicando la regla de ratchet de abajo: líneas subió 90→91 (margen tras la subida +2.28 pts); ramas se queda en 85 (87.84 − 2 = 85.84 trunca a 85, margen +2.84 pts); funciones se queda en 84 porque la cobertura de funciones medida retrocedió desde #619 (86.74 → 85.32, margen +1.32 pts por debajo del colchón de 2 pts — el aviso de margen bajo de #633 ya lo señala). **Regla de ratchet (#860):** un piso estático congela el crecimiento, así que cada re-medición deliberada (release o round) debe subir cada piso a floor(medido − 2 pts) por métrica y **nunca** bajarlo; una métrica cuya cobertura medida no sostiene el colchón de 2 pts mantiene su piso actual y sigue visible vía el aviso de margen bajo de #633 hasta que los tests restauren el margen. Actualiza `THRESHOLDS`, la cabecera del script, esta sección (EN+ES) y `model-router/test/coverage-policy.test.mjs` a la vez. Para subir o bajar un piso de forma deliberada, actualiza `THRESHOLDS` en `scripts/check-coverage.mjs` y esta sección a la vez; los flags CLI `--lines/--branches/--functions` permiten un override temporal para una ejecución. Desde #414 el script también imprime el **margen** (medido − piso, en puntos) por métrica, y un job dedicado ejecuta el mismo script sobre Node 26 fuera del matrix, así que su coste de CI incremental es un único job Linux extra con una ejecución de cobertura — sin expansión del matrix — mientras hace visible temprano en los logs la deriva del runtime más nuevo. Nota histórica: esa pierna nació como el job informativo `coverage-node-info` con `continue-on-error: true` a nivel de job; #425 añadió una anotación `::warning::` visible y una entrada en el GitHub Step Summary en caso de fallo para que la degradación no pasara desapercibida; y #429 la promovió al job **bloqueante** `coverage-node-gate` — una regresión en Node 26 ahora falla el build (datos de medición abajo).

**Datos de la decisión Node 26 / Node 26 decision data (#429).** Tres corridas de CI el 2026-12-06 (`workflow_dispatch` sobre las refs `dispatch-429-a/b/c` — [run 1](https://github.com/svg153/copilot-model-router/actions/runs/47608523250), [run 2](https://github.com/svg153/copilot-model-router/actions/runs/47608526281), [run 3](https://github.com/svg153/copilot-model-router/actions/runs/47608530167)) midieron la pierna `coverage-node-info` del runner ubuntu en **líneas 90.52% / ramas 86.14% / funciones 85.71%** en las tres (varianza cero; márgenes +2.52 / +2.14 / +3.71 puntos sobre los pisos). Tres corridas locales complementarias en Node v26.10.0 (Windows) midieron 90.56 / 86.29–86.33 / 85.71 con los mismos márgenes. Todas las métricas se mantuvieron establemente por encima de los pisos, así que según la regla de decisión de la issue la pierna informativa se **promovió a gate**: el job ahora es `coverage-node-gate`, ejecuta `scripts/check-coverage.mjs` en Node 26 sin `continue-on-error` y bloquea el build ante una regresión. Los pisos en ese momento (88/84/82; 90/85/84 tras #624/#631; 91/85/84 tras el ratchet de #860), el matrix (`["22","24"]`) y `engines` siguen sin cambios; el paso de #425 se conserva como diagnóstico de fallo (ahora una entrada de Step Summary en lugar del aviso "CI stays green"). El marcador de política en inglés de arriba es el que verifica el guard.

## 3. Release trigger policy / Política de disparo de releases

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

**Release integrity / Integridad de releases (issue #945):**

EN: after a release is published, `release.yml` runs
`scripts/publish-checksums.mjs`, which computes SHA256 digests of the release
assets and attaches a `SHA256SUMS.txt` to the same GitHub release
(`--clobber`, so re-runs replace it). The installer consumes it:
`install.ps1 -FromRelease -Version <tag>` downloads the release zip and the
sums file from GitHub and verifies the SHA256 fail-closed — a digest mismatch,
a missing sums file or a missing entry aborts the installation before anything
is extracted. `-SkipChecksum` bypasses the check but warns explicitly. This
covers corruption and tampering in transit; it does not protect against a
compromised origin release. `model-router/test/publish-checksums.test.mjs` pins
the file format and the CLI behavior.

ES: tras publicar una release, `release.yml` ejecuta
`scripts/publish-checksums.mjs`, que calcula los digests SHA256 de los assets
de la release y adjunta un `SHA256SUMS.txt` a la misma GitHub release
(`--clobber`, así los re-runs lo reemplazan). El instalador lo consume:
`install.ps1 -FromRelease -Version <tag>` descarga el zip de la release y el
fichero de sumas desde GitHub y verifica el SHA256 de forma fail-closed — un
digest que no coincide, sumas ausentes o una entrada ausente abortan la
instalación antes de extraer nada. `-SkipChecksum` evita la comprobación pero
avisa explícitamente. Esto cubre corrupción y manipulación en tránsito; no
protege de una release de origen comprometida.
`model-router/test/publish-checksums.test.mjs` fija el formato del fichero y el
comportamiento del CLI.

## 4. GitHub Actions pinning policy / Política de pin de GitHub Actions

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

## 5. Dependency audit policy (supply-chain gate) / Política de auditoría de dependencias (gate de cadena de suministro)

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

## 6. Server startup performance gate / Gate de performance de arranque del servidor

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
policy of section 4 in `docs/testing.md`). The gate still catches the regression class it exists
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
presupuestos de timing de la sección 4 en `docs/testing.md`). El gate sigue capturando la clase de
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

## 7. Workflow YAML validation gate / Gate de validación YAML de workflows (issue #660)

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

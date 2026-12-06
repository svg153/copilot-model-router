# Testing and CI gates / Pruebas y gates de CI

> Bilingual reference (ES/EN) split out of the README by issue #337.
> The commands every change must pass locally and in CI: the routing regression suite, the lint gate, the golden-file pins, the HTTP end-to-end runs and the README figure checks.
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337.
> Los comandos que todo cambio debe pasar en local y en CI: la suite de regresión de enrutado, el gate de lint, los pines dorados, las tandas e2e por HTTP y las comprobaciones de cifras del README.

---

## 1. Commands / Comandos

The routing regression tests run with `npm test`, which delegates to
`node --test model-router/test/` (the whole directory; see `package.json`).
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

Beyond the unit suite, `npm run e2e` boots the **real** loopback server on an
ephemeral `127.0.0.1` port with a throwaway `COPILOT_HOME` and drives the full
flows over HTTP: router save, config save, router apply (model pins), undo, the
412 optimistic-concurrency conflict, the 400 ClientError contract, the token
guard (`403` without `X-Router-Token`, and — since #197 — `403` on `GET /events?token=`
whose anonymous requests also never consume an SSE slot), a sanitized `GET /catalog`, and the
canvas HTML (`BOOT.routerToken` plus all ten `client-*.mjs` modules embedded).
It prints `ok N/N` and exits non-zero on any failure, never touches your real
files, and never logs the token. Teardown is best-effort: closing the server and
removing the temp home retry, then warn — a locked directory (Windows `EBUSY`)
can no longer turn a passing run red. `node scripts/smoke.mjs` (`npm run smoke`)
is only a syntax check — this e2e run is the functional gate.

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

ES: la suite de regresión de enrutado se lanza con `npm test` (`node --test model-router/test/`, todo el directorio; ver `package.json`). El análisis estático va con `npm run lint` (`eslint . --max-warnings 0`, issue #199): un juego de reglas de solo corrección — las recomendadas de JavaScript sin formato, enumeradas en `eslint.config.mjs` — sobre los `.mjs`/`.js` propios del repo, excluyendo `node_modules/`, `model-router/data/`, `model-router/vendor/`, los pines `__golden__/` generados y los fixtures del renderer. Un job `lint` en `.github/workflows/test.yml` lo aplica a cada PR. No hay formador a propósito: `npm run lint` nunca se queja del estilo.

Tras un cambio intencional y revisado del renderer, los pines dorados se regeneran con `npm run goldens:update -- --yes` (`scripts/update-goldens.mjs`, issue #261). Cada módulo `renderer/client-*.mjs` tiene su propio pin `__golden__/client-*.js`, y la suite falla si se añade un módulo cliente sin pin o si `update-goldens.mjs` deja de regenerarlo. Reescribir un golden es siempre un acto deliberado: sin `--yes` (o `UPDATE_GOLDENS=1`) el script sale con 1 y no escribe nada, `npm run goldens:check` solo informa de la deriva, y `.github/workflows/test.yml` ejecuta esa comprobación — así que un `npm test` a secas sigue fallando ante la deriva en lugar de curarla. `npm run regen-golden` sobrevive solo como alias deprecado que reenvía al mismo script con guardas. El flujo completo de ficheros dorados — comandos, gate de CI y pasos de regeneración — vive en [`golden-files.md`](golden-files.md).

Además de la suite unitaria, `npm run e2e` arranca el **servidor real** en un puerto efímero `127.0.0.1` con un `COPILOT_HOME` desechable y recorre los flujos completos por HTTP: guardado de router, guardado de configuración, aplicar router (fijación de modelos), deshacer, el conflicto 412 de concurrencia optimista, el contrato 400 de `ClientError`, el guardián de token (`403` sin `X-Router-Token` y — desde #197 — `403` en `GET /events?token=`, cuyas peticiones anónimas tampoco consumen plaza SSE), un `GET /catalog` saneado y el HTML del canvas (`BOOT.routerToken` más los diez módulos `client-*.mjs` incrustados). Imprime `ok N/N` y sale con código distinto de cero si algo falla, nunca toca tus archivos reales y nunca registra el token. La limpieza es de lo mejor posible: cerrar el servidor y borrar el home temporal reintentan y avisan, sin fallar; un directorio bloqueado (`EBUSY` en Windows) ya no puede poner roja una tanda que pasa. `node scripts/smoke.mjs` (`npm run smoke`) solo comprueba sintaxis — esta tanda e2e es el gate funcional.

`npm run e2e:renderer` añade la mitad cliente del bucle: `CLIENT_ROUTERS` se monta en un sandbox `vm` (los mismos globals que ofrece el canvas) y se maneja contra el mismo servidor loopback real. Diez flujos: deshacer sin instantánea previa (400 + razón del servidor), guardar un router nuevo (resincronización de lista y revisión, `originalName` omitido), renombrar mediante guardado (`originalName` enviado y fichero del router viejo jubilado, #146), deshacer de ese renombrado, el marcador de deshacer siguiendo la pila de instantáneas hasta agotarse (#166), borrar, un borrado 412 que adopta la carga de conflicto del servidor, aplicar (ajustes de rol actualizados, `routersRevision` intacta según #102), un aplicar degradado (200 + aviso mostrado como `warn`, #120) y aplicar con cambios sin guardar abriendo el modal de confirmación (#119). Seis más montan `CLIENT_CORE` + `CLIENT_ACTIONS` (#165): guardar configuración (estado, revisión, disco y barra de deshacer sincronizados), un 412 al guardar que adopta la carga del servidor y deja al modal de conflicto descartar cambios locales, el cambio de idioma de la UI (`UI_LANG`, `mr-lang`, texto dinámico traducido), restaurar valores de fábrica (modal de revisión, escritura solo al confirmar, `baseRevision` protegida según #102), refresco de catálogo/datos (fallback contra directo) y un guardado degradado seguido de un deshacer en inglés (#120 + #142).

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

`.github/workflows/test.yml` runs, in order: `node scripts/smoke.mjs`, `node scripts/test-packaging.mjs`, `node scripts/build-data.mjs --verify`, both README gates, `npm run goldens:check`, `node --test model-router/test/*.test.mjs`, `npm run e2e`, `npm run e2e:renderer` and `node scripts/check-release-integrity.mjs`. The informational coverage step (issue #374, section 4 below) also runs, pinned to the ubuntu + Node 22 leg, but it can never fail the build.

`.github/workflows/test.yml` ejecuta, en orden: `node scripts/smoke.mjs`, `node scripts/test-packaging.mjs`, `node scripts/build-data.mjs --verify`, ambos gates del README, `npm run goldens:check`, `node --test model-router/test/*.test.mjs`, `npm run e2e`, `npm run e2e:renderer` y `node scripts/check-release-integrity.mjs`. También corre el paso informativo de cobertura (issue #374, sección 4 más abajo), fijado a la pierna ubuntu + Node 22, pero nunca puede fallar el build.

## 4. Test coverage (informational) / Cobertura de tests (informativa)

EN: `npm run test:coverage` (`node --test --experimental-test-coverage model-router/test/`) runs the same unit suite as `npm test` but prints the per-file coverage summary — line, branch, function and statement percentages for every module under `model-router/`. Coverage is **informational, not a gate**: the CI step in `.github/workflows/test.yml` uses `continue-on-error: true` and runs only on one matrix leg (ubuntu-latest, Node 22) so the rerun does not multiply the job cost and a coverage regression never turns a PR red. The real gate remains the suite itself. No minimum threshold is enforced; the summary is there to spot blind spots when reviewing changes.

ES: `npm run test:coverage` (`node --test --experimental-test-coverage model-router/test/`) ejecuta la misma suite unitaria que `npm test` pero imprime el resumen de cobertura por fichero — porcentajes de líneas, ramas, funciones y sentencias para cada módulo de `model-router/`. La cobertura es **informativa, no un gate**: el paso de CI en `.github/workflows/test.yml` usa `continue-on-error: true` y corre solo en una pierna del matrix (ubuntu-latest, Node 22) para que la rerun no multiplique el coste del job y una regresión de cobertura nunca ponga rojo un PR. El gate real sigue siendo la suite en sí. No se exige umbral mínimo; el resumen sirve para detectar puntos ciegos al revisar cambios.

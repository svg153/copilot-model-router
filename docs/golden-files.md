# Golden files / Ficheros dorados

> Bilingual reference (ES/EN) for the golden pins under
> `model-router/test/__golden__`: what they are, how CI enforces that they stay
> in sync with the renderer, and the deliberate flow a developer follows to
> regenerate them when an expected renderer change lands. Introduced by issue
> #261 (guarded regeneration + CI gate) and documented end-to-end here by issue
> #339.
>
> Referencia bilingüe (ES/EN) de los pines dorados bajo
> `model-router/test/__golden__`: qué son, cómo CI garantiza que sigan
> sincronizados con el renderer y el flujo deliberado que sigue quien desarrolla
> para regenerarlos cuando entra un cambio esperado en el renderer. Introducido
> por la issue #261 (regeneración controlada + gate en CI) y documentado de
> principio a fin aquí por la issue #339.

---

## 1. What the goldens are / Qué son los goldens

The renderer modules under `model-router/renderer/` emit large static strings —
the whole document HTML, the stylesheet, the body skeleton and one embedded
script per client module. `npm test` compares those strings byte-for-byte against
committed copies, so any unintended drift in the shipped bytes fails the build
instead of silently changing what every Copilot session downloads.

Los módulos del renderer bajo `model-router/renderer/` emiten cadenas estáticas
grandes — el HTML del documento completo, la hoja de estilos, el esqueleto del
body y un script incrustado por módulo cliente. `npm test` compara esas cadenas
byte a byte contra copias commiteadas, así que cualquier deriva no intencionada
en los bytes que se distribuyen rompe el build en lugar de cambiar en silencio lo
que descarga cada sesión de Copilot.

Each pin lives in `model-router/test/__golden__/` and is written by exactly one
pinned module:

| Golden file | Source module | Export |
| --- | --- | --- |
| `renderer.html` | `model-router/renderer/index.mjs` | `renderHtml(FIXTURE)` (document, built from `model-router/test/fixtures/renderer-state.mjs`) |
| `styles.css` | `model-router/renderer/styles.mjs` | `STYLES` |
| `body.html` | `model-router/renderer/body.mjs` | `BODY` |
| `client-core.js` | `model-router/renderer/client-core.mjs` | `CLIENT_CORE` |
| `client-routing.js` | `model-router/renderer/client-routing.mjs` | `CLIENT_ROUTING` |
| `client-routers.js` | `model-router/renderer/client-routers.mjs` | `CLIENT_ROUTERS` |
| `client-routers-core.js` | `model-router/renderer/client-routers-core.mjs` | `CLIENT_ROUTERS_CORE` |
| `client-catalog.js` | `model-router/renderer/client-catalog.mjs` | `CLIENT_CATALOG` |
| `client-bench.js` | `model-router/renderer/client-bench.mjs` | `CLIENT_BENCH` |
| `client-scene.js` | `model-router/renderer/client-scene.mjs` | `CLIENT_SCENE` |
| `client-scene-render.js` | `model-router/renderer/client-scene-render.mjs` | `CLIENT_SCENE_RENDER` |
| `client-guide.js` | `model-router/renderer/client-guide.mjs` | `CLIENT_GUIDE` |
| `client-actions.js` | `model-router/renderer/client-actions.mjs` | `CLIENT_ACTIONS` |
| `client-modal.js` | `model-router/renderer/client-modal.mjs` | `CLIENT_MODAL` |
| `client-sse.js` | `model-router/renderer/client-sse.mjs` | `CLIENT_SSE` |
| `client-health.js` | `model-router/renderer/client-health.mjs` | `CLIENT_HEALTH` |
| `client-history.js` | `model-router/renderer/client-history.mjs` | `CLIENT_HISTORY` |
| `client-compare.js` | `model-router/renderer/client-compare.mjs` | `CLIENT_COMPARE` |
| `client-bench-panel.js` | `model-router/renderer/client-bench-panel.mjs` | `CLIENT_BENCH_PANEL` |

Four pieces must stay aligned, and the suite fails if they diverge:

* the write registry `GOLDENS` in `scripts/update-goldens.mjs`,
* the assertions in `model-router/test/renderer-golden.test.mjs`,
* the cross-check in `model-router/test/goldens-update-script.test.mjs`, and
* the table above, verified by `model-router/test/golden-docs-sync.test.mjs`
  (issue #960): a golden file that exists under `model-router/test/__golden__`
  but is not listed here (or a listed file that does not exist) fails the suite.

Cuatro piezas deben estar alineadas, y la suite falla si divergen:

* el registro de escrituras `GOLDENS` en `scripts/update-goldens.mjs`,
* las aserciones en `model-router/test/renderer-golden.test.mjs`,
* la comprobación cruzada en `model-router/test/goldens-update-script.test.mjs`, y
* la tabla de arriba, verificada por `model-router/test/golden-docs-sync.test.mjs`
  (issue #960): un fichero dorado que exista en `model-router/test/__golden__` pero
  no aparezca listado aquí (o un fichero listado que no exista) rompe la suite.

---

## 2. The CI gate / El gate en CI

`.github/workflows/test.yml` runs the read-only check on every push to `main` and
every pull request, on the Linux legs of the matrix:

```yaml
- name: Verify golden pins match the renderer (#261)
  if: matrix.os == 'ubuntu-latest'
  run: npm run goldens:check
```

`npm run goldens:check` maps to `node scripts/update-goldens.mjs --check`, which
compares the current renderer output with the committed pins and **never writes**.
If a pin is stale (or an orphan file with no pinned module is present) it exits `1`
and the PR goes red, so drift is caught as a normal CI failure instead of being
auto-healed. CI can therefore prove the goldens are in sync without ever being
able to rewrite them.

`.github/workflows/test.yml` ejecuta la comprobación de solo lectura en cada push
a `main` y en cada pull request, en las patas Linux de la matriz:

`npm run goldens:check` equivale a `node scripts/update-goldens.mjs --check`, que
compara la salida actual del renderer con los pines commiteados y **nunca escribe**.
Si un pin está obsoleto (o hay un huérfano sin módulo fijado) sale con `1` y la PR
se pone roja, así que la deriva se detecta como un fallo normal de CI en lugar de
auto-curarse. CI puede demostrar que los goldens están sincronizados sin poder
reescribirlos jamás.

Because the check is read-only and passes on a clean tree, it never introduces
false failures: a PR that did not touch the renderer stays green.

Como la comprobación es de solo lectura y pasa con el árbol limpio, nunca introduce
falsos fallos: una PR que no toca el renderer sigue en verde.

Since issue #922 a second, stricter gate runs right after it:
`npm run goldens:guard` (`scripts/check-goldens.mjs`) regenerates every pinned
golden into a throwaway temp dir and compares the rendered bytes
**byte-for-byte** with the committed files, failing on stale, missing or orphaned
pins. It never writes to the repo and shares the pin registry of
`scripts/update-goldens.mjs`, so there is a single source of truth for what a
golden is.

Desde la issue #922 corre justo detrás un segundo gate más estricto:
`npm run goldens:guard` (`scripts/check-goldens.mjs`) regenera cada golden fijado
en un directorio temporal desechable y compara los bytes renderizados
**byte a byte** con los ficheros commiteados, fallando ante pines obsoletos,
ausentes u huérfanos. Nunca escribe en el repo y comparte el registro de pines de
`scripts/update-goldens.mjs`, así que hay una única fuente de verdad de lo que es
un golden.

---

## 3. Regenerating the goldens / Regenerar los goldens

Rewriting a golden must be a deliberate, reviewable human act — never something a
stray `npm test` or a CI run can do on its own. `scripts/update-goldens.mjs` is the
single guarded entry point.

Reescribir un golden debe ser un acto humano deliberado y revisable — nunca algo
que un `npm test` despistado o una ejecución de CI pueda hacer solo.
`scripts/update-goldens.mjs` es el único punto de entrada protegido.

When an intentional renderer change lands:

1. Change the renderer module(s) as usual.
2. Regenerate the pins, confirming the write explicitly:
   ```bash
   npm run goldens:update -- --yes
   ```
3. Review the diff and commit it **together** with the renderer change, so the pin
   and the code that produces it move in the same reviewed commit:
   ```bash
   git diff -- model-router/test/__golden__
   ```
4. Push: CI runs `npm run goldens:check` against the committed pins, which now match.

Cuando entra un cambio deliberado en el renderer:

1. Cambia el o los módulos del renderer como siempre.
2. Regenera los pines, confirmando la escritura explícitamente:
   `npm run goldens:update -- --yes`
3. Revisa el diff y commitealo **junto** con el cambio del renderer, para que el
   pin y el código que lo produce viajen en el mismo commit revisado:
   `git diff -- model-router/test/__golden__`
4. Empuja: CI ejecuta `npm run goldens:check` contra los pines commiteados, que ya
   coinciden.

### Command reference / Referencia de comandos

| Command | What it does | Exit codes |
| --- | --- | --- |
| `npm run goldens:check` | Verify only, never writes. This is the CI gate. Fails (`1`) on drift. | `0` in sync · `1` drift |
| `npm run goldens:guard` | Byte-exact companion gate (#922): regenerates into a temp dir and compares byte-for-byte; fails on stale, missing or orphan pins. Never writes to the repo. | `0` in sync · `1` drift · `2` usage |
| `npm run goldens:update -- --dry-run` | Show what an update would change, without writing. | `0` |
| `npm run goldens:update -- --yes` | Regenerate and write the changed pins, then re-verify them against the renderer. | `0` ok · `1` still stale |
| `npm run goldens:update -- --yes --prune` | Also delete golden files no pinned module writes. | `0` · `1` |
| `UPDATE_GOLDENS=1 npm run goldens:update` | Same as `--yes`, via environment (for local tooling). | `0` · `1` |

Without `--yes` (or `UPDATE_GOLDENS=1`) an update **refuses**: it exits `1` and
writes nothing. A bad flag combination exits `2` with usage text.

Sin `--yes` (o `UPDATE_GOLDENS=1`) una actualización **se niega**: sale con `1` y no
escribe nada. Una combinación de flags inválida sale con `2` y muestra el uso.

### Deprecated alias / Alias deprecado

`npm run regen-golden` survives only as a deprecated alias that forwards every
argument to `scripts/update-goldens.mjs`. It now emits a warning and refuses to
write without confirmation, so it is no longer the uncontrolled path issue #261
removed. Prefer `npm run goldens:update -- --yes` / `npm run goldens:check`.

`npm run regen-golden` sobrevive solo como alias deprecado que reenvía todos los
argumentos a `scripts/update-goldens.mjs`. Ahora emite un aviso y se niega a escribir
sin confirmación, así que ya no es el camino sin control que la issue #261 eliminó.
Prefiere `npm run goldens:update -- --yes` / `npm run goldens:check`.

---

## 4. Why the write is guarded / Por qué la escritura está protegida

The suite compares the renderer byte-for-byte against these pins, so whoever (or
whatever) can rewrite the pins can also make a real regression green. Keeping the
write behind an explicit flag means:

* a golden change always appears as a reviewable diff in a commit, never as a
  side effect of running the tests, and
* CI, which only ever runs `--check`, cannot silently heal drift to pass.

La suite compara el renderer byte a byte contra estos pines, así que quien pueda
reescribirlos puede convertir una regresión real en verde. Mantener la escritura tras
un flag explícito significa que:

* un cambio de golden siempre aparece como un diff revisable en un commit, nunca como
  efecto secundario de ejecutar los tests, y
* CI, que solo ejecuta `--check`, no puede curar en silencio la deriva para pasar.

---

## 5. Structural tests / Tests estructurales (issue #524)

The golden suite is hybrid. Alongside the byte-exact pins, `model-router/test/renderer-structural.test.mjs`
runs checks that are **not** byte comparisons, so a deliberate cosmetic change to the
renderer never forces a structural regen — only the byte goldens of section 3 do.

La suite de goldens es híbrida: junto a los pines byte-exactos,
`model-router/test/renderer-structural.test.mjs` ejecuta comprobaciones que **no** son
comparaciones de bytes, así que un cambio cosmético deliberado en el renderer nunca
fuerza una regeneración estructural — solo los goldens byte de la sección 3 lo hacen.

What the structural test verifies (all stable across runs):

* **Section ids**: the rendered canvas keeps the ids of the key sections (`roles`,
  `subagents`, `routersList`, `catalogTable`, `benchTable`, `scatter`, `scene3d`,
  `guideDefs`, …) and every `data-tab` nav button has its matching `data-panel`
  section. The client modules query these ids at runtime; losing one silently empties
  a whole tab.
* **CSP sha256 hashes**: the `Content-Security-Policy` header served by `GET /`
  (built in `model-router/server/routes.mjs`, issues #464/#484) never contains
  `'unsafe-inline'`, and every `'sha256-…'` fragment in `script-src` / `style-src` is
  recomputed here from the inline `<script>` / `<style>` blocks of the **served**
  document, proving the header pins the real bytes.

Qué verifica el test estructural (todo estable entre ejecuciones):

* **Ids de secciones**: el canvas renderizado conserva los ids de las secciones clave
  (`roles`, `subagents`, `routersList`, `catalogTable`, `benchTable`, `scatter`,
  `scene3d`, `guideDefs`, …) y cada botón `data-tab` tiene su sección `data-panel`
  correspondiente. Los módulos cliente consultan estos ids en tiempo de ejecución;
  perder uno vacía una pestaña entera en silencio.
* **Hashes sha256 del CSP**: la cabecera `Content-Security-Policy` que sirve `GET /`
  (generada en `model-router/server/routes.mjs`, issues #464/#484) nunca contiene
  `'unsafe-inline'`, y cada fragmento `'sha256-…'` de `script-src` / `style-src` se
  recalcula aquí a partir de los bloques `<script>` / `<style>` en línea del documento
  **servido**, demostrando que la cabecera fija los bytes reales.

### When a structural test fails / Cuándo falla un test estructural

A structural failure is a **code regression**, never something to regenerate: a section
id disappeared, tabs and panels diverged, or a CSP hash stopped matching the served
HTML. Fix the renderer or `routes.mjs` until the test is green again. There is no
`--yes` for these checks, by design.

Un fallo estructural es una **regresión de código**, nunca algo que regenerar:
desapareció un id de sección, divergieron pestañas y paneles, o un hash del CSP dejó
de coincidir con el HTML servido. Arregla el renderer o `routes.mjs` hasta que el test
vuelva a estar verde. No existe un `--yes` para estas comprobaciones, por diseño.

The regen ritual only applies to the byte goldens (section 3): after an intentional
renderer change run `npm run goldens:update -- --yes` (the deprecated
`npm run regen-golden` alias forwards to the same guarded script), review
`git diff -- model-router/test/__golden__`, and commit the pins together with the
renderer change. The structural test must stay green in that same commit without any
regeneration.

El ritual de regen solo aplica a los goldens byte (sección 3): tras un cambio
deliberado en el renderer ejecuta `npm run goldens:update -- --yes` (el alias
deprecado `npm run regen-golden` reenvía al mismo script protegido), revisa
`git diff -- model-router/test/__golden__` y commitea los pines junto al cambio del
renderer. El test estructural debe seguir verde en ese mismo commit sin ninguna
regeneración.

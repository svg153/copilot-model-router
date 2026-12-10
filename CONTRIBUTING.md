# Contributing — copilot-model-router

Guía breve (≈1 página) para contribuir. El detalle de arquitectura y tests vive en `docs/`.

## Puesta en marcha

```bash
npm install
npm test           # suite completa (scripts/run-tests.mjs con NODE_ENV=test)
npm run lint       # eslint --max-warnings 0
npm run e2e        # smoke del servidor
npm run e2e:renderer  # flujos de renderer (scripts/test-renderer-flows.mjs)
```

CI (`.github/workflows/test.yml`) ejecuta la matriz ubuntu/windows × node 22/24,
con un gate de cobertura bloqueante en Node 26: un PR solo se mergea con todas
las piernas verdes.

## Activación de hooks (opt-in)

Tras clonar el repo **nada se instala automáticamente**: los hooks versionados
(`.githooks/pre-push` y `.githooks/commit-msg`, este último añadido en #937) están
inactivos hasta que apuntes `core.hooksPath` a `.githooks`. Para activarlos todos:

```bash
npm run hooks           # core.hooksPath = .githooks
```

Verifica que la activación quedó efectiva:

```bash
git config core.hooksPath    # debe imprimir .githooks
```

El hook `.githooks/pre-push` ejecuta `npm run check:prepush` (lint +
`check:docs:commands` + `check:readme` + `check:readme:i18n`; <10 s y sin suite
completa) y bloquea el push si falla. Para omitirlo puntualmente:
`git push --no-verify`; para desactivar los hooks: `git config --unset core.hooksPath`.

## Convenciones de commits

- Mensaje estilo *conventional commits*: `feat:`, `fix(scope):`, `test:`, `docs:`, `chore:`.
- Un commit = una preocupación. Si un cambio mezcla dos cosas, divide en dos commits
  (y preferiblemente dos PRs si son independientes).
- Cierra issues con la keyword en inglés en el body del PR: `Closes #<n>`.
- Trailer obligatorio en commits generados por agentes:
  `Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>`.

## Separar formatting de lógica

Los PRs que mezclan reformatting con cambios lógicos (mezcla frecuente en refactors grandes) dificultan el
review: el diff ya no muestra solo lo que importa. Regla:

1. **Commit 1 — formatting puro** (sin cambios semánticos; verificable con `git diff -w`
   vacío o con el linter/formateador en modo check).
2. **Commit 2 — lógica** (el cambio funcional, con su test).

### Antes (mezcla — evitar)

```text
fix(routing): validate model pins against the catalog on save

- reindent whole file with 2-space tabs
- rename variable cfg -> config in 40 lines
- actual fix: validate pins against catalog (#388)
```

El reviewer tiene que buscar el fix entre 400 líneas de ruido.

### Después (separado — recomendado)

```text
style(routing): reindent and rename cfg -> config (no logic change)
fix(routing): validate model pins against the catalog on save (#388)
```

Cada commit se revisa por separado; `git show <fix-commit>` muestra solo la lógica.

### Cómo verificar que un commit de formatting es puro

```bash
git diff <commit>^ <commit> -w        # debe salir vacío o solo whitespace
npm run lint                          # el formateador/linter queda satisfecho
npm test                              # sigue verde: ninguna lógica cambió
```

## Tests

- Tests unit/e2e en `model-router/test/` (ESM, `node --test`, nombres en español).
- Flujos de renderer en `model-router/test/renderer-flows/` — el wrapper
  `scripts/test-renderer-flows.mjs` los recoge automáticamente; no hace falta tocar
  `package.json` al añadir un flujo.
- No dupliques cobertura: antes de escribir un test, busca el flujo existente
  (`git grep "<flujo>" origin/main -- model-router/test/`).

## Seguridad

- Cero credenciales/secretos en código, logs, PRs o issues.
- Nada de `innerHTML` en el renderer; usa las helpers de DOM existentes.
- Nada de `new Function()` en código de producción: solo se permite en tests que
  evalúan código distribuido real (ver `docs/testing.md` → "Prohibited
  pattern: `new Function()`", issue #497).
- Respeta `no-store` en respuestas del servidor y la jerarquía de `ClientError`.

## Guard de mensajes de commit (issue #936)

El hook versionado `.githooks/commit-msg` (activado con `npm run hooks`) rechaza
mensajes de commit que contengan:

- Secretos con forma de token (`ghp_…`, `github_pat_…`, `AKIA…`, `sk-ant-…`,
  `xox[baprs]-…`, cabeceras de clave privada).
- Trailers de review ajenos: `review@local` o autores `r<N>-review` (contaminación
  real de 220 commits en histórico; los agentes nunca deben copiar identidades de
  `git log`).

La lógica es testeable en `scripts/check-commit-msg.mjs` (cubierta por
`model-router/test/commit-msg-guard.test.mjs`): extiende ahí, no en el hook.

## Agentes

Los agentes (Copilot CLI/app, subagentes de la Software Factory) deben leer
[`AGENTS.md`](AGENTS.md): mapa del repo, gates reales, convenciones, reglas duras y
lecciones verificadas.

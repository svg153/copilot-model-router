---
name: release-round
description: Publicar releases semánticas de copilot-model-router al cerrar un round de la Software Factory. Usar cuando el round esté cerrado, los PRs mergeados y la suite verde, y haya que bumpear versión, crear tag y gh release; también para verificar que un release quedó publicado y con la versión correcta.
---

# Release round — procedimiento verificado

Playbook de releases del repo (lección: antes de #934/#935 hubo ~190 releases no
semánticas; desde entonces la clasificación es obligatoria).

## 1. Clasificación semver

Sobre los commits del round (`git log <último-tag>..origin/main`):

| Cambio | Bump |
| --- | --- |
| `BREAKING CHANGE` o incompatibilidad de contrato/API | major |
| Al menos un `feat:` | minor |
| Solo `fix:` / `docs:` / `test:` / `chore:` | patch |

Nunca reutilizar el mismo `X.Y.Z` ya publicado; el bump siempre es estrictamente
creciente respecto al último tag (`git tag --sort=-v:refname | head -1`).

## 2. Pasos

1. `git fetch origin` y confirmar que `origin/main` está verde (suite + smoke).
2. Bumpear `version` en `package.json` (y el manifest que lo refleje) en el commit de
   release; mensaje `chore(release): v<X.Y.Z> — Round <N>`.
3. Crear el tag `v<X.Y.Z>` y pushearlo; ejecutar `npm run check:release`
   (integridad versión/tag).
4. `gh release create vX.Y.Z -R svg153/copilot-model-router --title "vX.Y.Z — Round N"
   --notes-file <notas.md>` (notas: PRs del round con su issue, suite, resumen).
   Usar `--notes-file` para notas largas; nunca `--notes` inline multilínea en
   PowerShell.

## 3. Verificación obligatoria (nunca dar por hecho)

- `gh pr view N --json state` → `MERGED` para cada PR del round.
- `gh release view vX.Y.Z -R svg153/copilot-model-router --json isDraft,tagName` →
  `isDraft: false` y tag exacto.
- `npm run check:release` en verde.
- Las issues cerradas por el round aparecen `CLOSED` (`gh issue view N --json state`).

## 4. Reglas duras

- Cero secretos en las notas del release.
- Trailer de commit de agente:
  `Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>`.
- El hook `commit-msg` bloquea secretos y trailers `review@local` / `r<N>-review`;
  no hay que rodearlo — corregir el mensaje.
- Estado del bucle solo en `.software-factory/`; el release no modifica ese estado.
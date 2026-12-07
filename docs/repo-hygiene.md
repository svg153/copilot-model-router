# Higiene del repositorio

## Poda de ramas (issue #459)

El repositorio acumula ramas locales y remotas de trabajo histórico. Para mantenerlo limpio, se incluye el script `scripts/prune-branches.mjs` que lista y (opcionalmente) borra ramas candidatas a poda.

### Política de exclusión

Las siguientes ramas **nunca** se borran:

- `main`: la rama principal del repositorio.
- `task/*`: ramas activas del orquestador de Software Factory. Se excluyen si tienen un commit en las últimas 7 días (consideradas "recientes" y posiblemente en trabajo activo).
- Ramas con **pull request abierto** en GitHub: se detectan vía `gh pr list` (requiere token).

### Criterios de poda

**Ramas remotas (origin):**
- Ya mergeadas a `origin/main` (detectado con `git merge-base --is-ancestor`).
- Sin commits en más de 30 días (inactividad).

**Ramas locales:**
- Sin contraparte remota (huérfanas): la rama existe localmente pero no en origin.

### Uso

```bash
# Dry-run (por defecto): lista candidatas sin borrar nada
node scripts/prune-branches.mjs

# Ejecutar el borrado real
node scripts/prune-branches.mjs --confirm
```

### Token y gh CLI

El script usa `gh` CLI para detectar PRs abiertos. Puede obtener el token de:

1. Variable de entorno `GITHUB_TOKEN` o `GH_TOKEN`.
2. `gh auth token` (si estás autenticado con `gh auth login`).

**Sin token:** el script degrada a modo local-only. En `--confirm` sin token, **no se borran ramas remotas** por seguridad (solo ramas locales huérfanas). Se muestra un aviso explícito.

### Ejemplo de salida (dry-run)

```
Analizando ramas de origin...

  214 ramas remotas detectadas
  27 ramas locales detectadas

  ⚠ gh no autenticado: no se podra verificar PRs abiertos ni borrar remotamente sin confirmacion manual.
  (Pasa GITHUB_TOKEN o ejecuta `gh auth login` para activar el modo completo.)

════════════════════════════════════════════════════
  Poda de ramas — modo dry-run
════════════════════════════════════════════════════

Ramas remotas analizadas: 214
Ramas locales analizadas: 27

📦 Candidatas a BORRAR (187):
  - origin/feature-old-1  (ya mergeada a main)
  - origin/fix-legacy     (inactiva ~45 dias)
  - origin/task/old-work  (inactiva ~60 dias)
  - ...

⏭  Excluidas (27):
  - origin/main  (ramas principal)
  - origin/task/active  (task/* reciente (activa en las ultimas 7 días))
  - origin/feature-open-pr  (pull request abierto)
  - ...

  ⚠ Este es un dry-run. No se borró nada.
  Para ejecutar: node scripts/prune-branches.mjs --confirm
```

### Integración en CI/CD

El script **no se ejecuta automáticamente en CI**. La poda real es un paso manual documentado aquí y en la issue #459. El script se incluye para que los mantenedores puedan limpiar el repositorio bajo demanda, siempre con `--dry-run` por defecto para revisión previa.

### Historial y auditoría

- **Issue #459**: "ci: script de poda de ramas (27 locales / 214 remotas acumuladas)"
- **Round**: r11 (Software Factory)
- **Fecha**: 2026-12-07

## Limpieza de worktrees y ramas `task/*` obsoletos (issue #518)

El orquestador de Software Factory crea worktrees y ramas `task/*` por cada
issue. Cuando el trabajo se mergea, esos artefactos quedan obsoletos. El script
`scripts/cleanup-task-branches.mjs` los detecta y (opcionalmente) los elimina.

### Criterio de obsolescencia

Una rama `task/*` es obsoleta cuando su contenido ya está en `origin/main`,
detectado por dos vías (issue #536):

- **Ancestría**: ramas locales con `git branch --merged origin/main`; ramas
  remotas (`origin/task/*`) cuya punta es ancestro de `origin/main`
  (`git merge-base --is-ancestor`).
- **Squash-aware (contención de contenido)**: el repo squash-mergea el 100% de
  sus PRs, así que los commits de una rama `task/*` nunca son ancestros de
  main. Una rama cuyo `git cherry origin/main <rama>` no tiene ninguna línea
  `+` (todos sus parches ya están en main con mismo contenido) cuenta como
  obsoleta. Aplicado también a ramas remotas. Es fail-safe conservador:
  cualquier duda (salida vacía o error de git) conserva la rama.
- Worktrees: obsoletos cuando su rama es una rama `task/*` ya obsoleta por
  cualquiera de las vías anteriores.

### Protecciones (nunca se toca)

- La rama del worktree actual ni el worktree desde el que se ejecuta el script.
- El main worktree del repositorio.
- Worktrees ajenos a este repositorio: solo se parsea la salida de
  `git worktree list --porcelain` de este repo.
- Ramas `task/*` no mergeadas (trabajo en curso).

### Uso

```bash
# Dry-run (por defecto): solo muestra lo que haría
node scripts/cleanup-task-branches.mjs

# Borrar: git worktree remove → git branch -d → git push origin --delete
node scripts/cleanup-task-branches.mjs --apply

# Borrados forzados (git branch -D / worktree remove --force)
node scripts/cleanup-task-branches.mjs --apply --force
```

Sin `--force` no se ejecuta ningún borrado destructivo forzado. El script sale
con código 0 también cuando no hay nada que hacer.

### Historial y auditoría

- **Issue #518**: "Script de limpieza de ramas task/* y worktrees obsoletos"
- **Round**: r14 (Software Factory)
- **Fecha**: 2026-12-07
- **Issue #536**: "cleanup-task-branches: detectar ramas squash-merkeadas
  (no solo ancestría)" — detección squash-aware vía `git cherry`.
- **Round**: r15 (Software Factory)
- **Fecha**: 2026-12-07
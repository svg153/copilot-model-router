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
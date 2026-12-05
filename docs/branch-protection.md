# Branch protection for CI and release gates / Protección de rama para los gates de CI y release

This document describes the recommended GitHub branch protection settings for
`main` in this repository. They make the gates defined in
`.github/workflows/` and `scripts/check-release-integrity.mjs` actually
enforceable: without them, a pull request can edit the very files that are
supposed to review it (e.g. empty `KNOWN_DRIFT` in the release integrity script,
or delete the `release-integrity` job from `test.yml`).

Este documento describe la configuración recomendada de protección de ramas de
GitHub para `main` en este repositorio. Hace que los gates definidos en
`.github/workflows/` y `scripts/check-release-integrity.mjs` sean realmente
obligatorios: sin ella, un pull request puede editar los propios ficheros que
deberían revisarlo (por ejemplo, vaciar `KNOWN_DRIFT` en el script de integridad
de releases, o borrar el job `release-integrity` de `test.yml`).

## Why / Por qué

`.github/CODEOWNERS` pins `@svg153` as the owner of:

- `.github/workflows/*` — every CI/release workflow.
- `scripts/check-release-integrity.mjs` — the release integrity gate (issue #195).

CODEOWNERS alone only *suggests* reviewers. It becomes a hard gate only when
branch protection requires a CODEOWNER approval on the paths they own. That is
the setting described below (issue #216).

`.github/CODEOWNERS` fija `@svg153` como owner de:

- `.github/workflows/*` — todos los workflows de CI/release.
- `scripts/check-release-integrity.mjs` — el gate de integridad de releases (issue #195).

CODEOWNERS por sí solo solo *sugiere* reviewers. Se convierte en gate duro
únicamente cuando la protección de rama exige la aprobación de un CODEOWNER en
las rutas que posee. Esa es la configuración descrita abajo (issue #216).

## Recommended settings / Configuración recomendada

Repo → **Settings → Branches → Add branch protection rule** (or edit the rule
for `main`):

1. **Branch name pattern:** `main`.
2. ✅ **Require a pull request before merging**
   - ✅ **Require review from Code Owners** — the core of this document: any PR
     touching `.github/workflows/*` or `scripts/check-release-integrity.mjs`
     cannot merge without an `@svg153` approval.
   - Required number of approving reviews: 1 (single-maintainer private repo;
     raise it if collaborators are added).
   - ✅ **Do not allow bypassing the above settings** — otherwise admins remain
     a self-service hole in the exact files this protection guards.
3. ✅ **Require status checks to pass before merging**
   - ✅ **Require branches to be up to date before merging**.
   - Select as **required**: the `lint`, `test` and `release-integrity` jobs of
     `.github/workflows/test.yml` (they appear once CI has run at least once on
     a PR).
4. ✅ **Restrict deletions** and, optionally, ✅ **Restrict who can push to
   matching branches** (leave the list empty so only PRs can reach `main`).
5. Keep the merge method stable (squash or merge, as your convention dictates):
   the auto-release workflow (`release.yml` bumps `package.json` and tags on
   merge to `main`) and the integrity gate scan commit history, so switching
   strategies mid-stream makes that scan harder to read.

Equivalent CLI (needs an admin token for the repo; run it once):

```powershell
gh api -X PUT "repos/svg153/copilot-model-router/branches/main/protection" `
  -H "Accept: application/vnd.github+json" `
  --input protection.json
```

where `protection.json` looks like (contexts must be enumerated exactly as
GitHub reports them, via
`gh api "repos/svg153/copilot-model-router/commits/<sha>/check-runs"`, and only
after the workflow produced a run on some PR — the snippet is a starting point,
not a copy-paste guarantee):

```json
{
  "required_status_checks": { "strict": true, "contexts": [] },
  "required_pull_request_reviews": {
    "required_approving_review_count": 1,
    "require_code_owner_reviews": true
  },
  "enforce_admins": true,
  "restrict_pushes": { "blocks_creations": false }
}
```

*En español:* los contexts de status checks deben enumerarse exactamente como
GitHub los reporta y solo después de que el workflow haya generado una ejecución
en algún PR; el fragmento anterior es un punto de partida, no una garantía.

## What this does NOT protect / lo que esto NO protege

- Scripts other than `check-release-integrity.mjs` (e.g. `build-data.mjs`) are
  not CODEOWNERS-pinned; add them to `.github/CODEOWNERS` if their integrity
  becomes gate-critical.
- GitHub releases and tags created through the API are outside branch
  protection; the `release-integrity` job is the detective control there
  (phantom release → red CI), not a preventive one.
- Without **Do not allow bypassing the above settings**, an admin token still
  defeats the gate.

## Relationship with the gates / relación con los gates

| Gate | Location | Failure mode without protection |
| --- | --- | --- |
| Lint | `test.yml` job `lint` | Delete/relax the job in the same PR |
| Tests + e2e | `test.yml` job `test` | Same |
| Release integrity (issue #195) | `test.yml` job `release-integrity` + `scripts/check-release-integrity.mjs` | Empty `KNOWN_DRIFT` or drop the job |
| Data/README manifest checks | `test.yml` steps `build-data.mjs --verify`, `check-readme.mjs` | Remove the steps |

With **Require review from Code Owners** enabled, each of those rows needs an
explicit `@svg153` approval on the diff, which turns the self-reviewable gates
into real ones.

Con **Require review from Code Owners** activado, cada una de esas filas
necesita una aprobación explícita de `@svg153` sobre el diff, lo que convierte
los gates autorrevisables en gates reales.

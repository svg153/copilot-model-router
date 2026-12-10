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

Equivalent CLI (needs an admin token for the repo; run it once — the scripted,
verified path below is the recommended one since #230):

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

## Applying it with the script / Aplicación con el script (issue #230)

The recipe above is manual, and manual is what failed: this document landed in
#226 while `GET .../branches/main/protection` kept answering 404.
`scripts/apply-branch-protection.mjs` turns the recommendation into a checkable,
applicable command with zero dependencies (global `fetch`; the token comes from
`GITHUB_TOKEN`/`GH_TOKEN` or, as a fallback, `gh auth token`). The token is never
printed.

```powershell
# 1. Ask GitHub what is missing. Read-only: only GETs, exit 0 even if the rule
#    does not exist (that gap is reported, not treated as a failure).
node scripts/apply-branch-protection.mjs --dry-run     # npm run apply:branch-protection

# 2. Apply and verify. The only mode that writes; needs an admin token.
node scripts/apply-branch-protection.mjs --apply

# 3. Confirm the steady state: the dry-run now reports "ya coincide".
node scripts/apply-branch-protection.mjs --dry-run
```

*En español:* la receta anterior es manual, y lo manual fue lo que falló: el
documento se publicó en #226 mientras el `GET` de protección seguía devolviendo
404. El script convierte la recomendación en un comando comprobable y aplicable,
sin dependencias (`fetch` global; token desde `GITHUB_TOKEN`/`GH_TOKEN` o
`gh auth token` como respaldo, nunca impreso). El `--dry-run` solo hace `GET` y
sale 0 informando el gap; `--apply` es el único modo que escribe.

What the script does:

- **Contexts are enumerated from the real check-runs** of the most recently
  updated pull request that ran CI (`GET /repos/{owner}/{repo}/pulls` →
  `GET /commits/{sha}/check-runs`), keeping only the jobs of
  `.github/workflows/test.yml`. GitHub matches required contexts by exact
  check-run name, so the matrix `test` job is four names, not one. Observed on
  this repo (issue #230):
  `lint`, `release-integrity`, `test (ubuntu-latest, 20)`,
  `test (ubuntu-latest, 22)`, `test (windows-latest, 20)`,
  `test (windows-latest, 22)`. Override the discovery with `--contexts <name>`
  (repeatable, or a JSON array — names contain commas, so a single value is one
  context).
- `--apply` PUTs `required_status_checks.contexts` (sorted, `strict: true`),
  `required_pull_request_reviews: null`, `restrictions: null`,
  `enforce_admins: true`, `allow_force_pushes: false`, `allow_deletions: false`;
  then GETs the rule back and compares. **Exit 0 only if the live rule matches
  the payload**; a rejected PUT or a mismatched verification exits 1, and an
  apply with no enumerable contexts refuses to write.
- The GET/PUT shapes differ (`{enabled: true}` vs `true`, `contexts` vs
  `checks[].context`), so the comparison normalizes both directions.
- Behavior is pinned without network in
  `model-router/test/branch-protection-script.test.mjs`: exact payload, dry-run
  performs no mutations, and every exit code.

*En español:* los contexts se obtienen de los check-runs reales de un PR reciente
(el job `test` es una matriz: cuatro nombres, no uno); `--apply` envía el
payload, vuelve a hacer `GET` y **solo sale 0 si coinciden**; si no se pueden
enumerar contexts se niega a escribir. La capa HTTP está mockeada en el test.

### Deviation from the manual recipe / desviación de la receta manual

The scripted profile sends `required_pull_request_reviews: null`, unlike the UI
settings above. The Software Factory orchestrator squash-merges through the API,
so requiring approving reviews would deadlock every merge. Keep the consequence
in mind:

- `.github/CODEOWNERS` (#226) still *routes* reviewers, but it stops being a hard
  gate: a PR touching `.github/workflows/*` can merge without an `@svg153`
  approval.
- The compensating controls are `enforce_admins: true` plus the required checks:
  any change to the gates must still turn `lint`, `test` and `release-integrity`
  green on `main`, and `release-integrity` remains the detective control for the
  release bookkeeping (#195).
- To restore the review gate, PUT `required_pull_request_reviews` with the
  snippet above; from then on the dry-run reports it as a gap in the opposite
  direction, by design.

*En español:* el perfil del script deshabilita los reviews porque el orquestador
hace squash-merge por API; exigir approvals bloquearía cada merge. CODEOWNERS
sigue dirigiendo reviewers pero deja de ser gate duro; los controles
compensatorios son `enforce_admins` y los status checks. Si se quiere el gate de
reviews, se aplica con el fragmento manual y el dry-run lo reportará como gap.

## Refresh-data PRs and the test suite / PRs de refresh-data y la suite de tests (issue #311)

The `Refresh model data` workflow opens its PR with the default `GITHUB_TOKEN`,
and a PR authored with that token never auto-triggers other workflows (GitHub's
recursion guard). That is why refresh-data PRs such as #286 merged data-only
changes with no `test.yml` checks. The fix (in `.github/workflows/`):

- `test.yml` accepts `workflow_dispatch` in addition to push/PR.
- After opening or updating the PR, `refresh-data.yml` runs
  `gh workflow run test.yml --ref chore/refresh-model-data`; an explicit
  dispatch is not subject to the recursion guard, and its checks attach to the
  PR head commit, so the PR shows `lint` and the `test` matrix before merge.

For branch protection this means: if the `lint`/`test` contexts above are set
as required, a refresh-data PR cannot merge until the dispatched suite is green
on its head SHA. The build-time `build-data.mjs --verify` gate remains as a
belt-and-braces check (dispatch is best-effort: it needs `workflow_dispatch`
to be defined on `main`, so the first refresh PR after this change may still
rely on it).

*En español:* los PRs de refresh-data se abrían con `GITHUB_TOKEN`, que no
dispara otros workflows (guarda anti-recursión), y por eso #286 se mergeó sin
CI. Desde #311, `test.yml` acepta `workflow_dispatch` y `refresh-data.yml`
lanza la suite explícitamente contra `chore/refresh-model-data` tras abrir el
PR; los checks quedan anclados al commit head del PR. Si `lint`/`test` son
status checks requeridos, el PR de refresh no puede mergearse sin la suite en
verde. El gate `--verify` en build se mantiene como redundancia.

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

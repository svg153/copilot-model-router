# AGENTS.md — working guide for AI agents

Entry point for any coding agent (Copilot CLI/app, Software Factory subagents) working on
this repository. Keep this file truthful: only reference commands and files that exist.
Issue [#936].

## What this repo is

Copilot Model Router: a local proxy that re-routes GitHub Copilot model traffic. Zero
runtime dependencies; the only devDependency is eslint. Node >= 20, ESM (`"type": "module"`).

## Repository map

| Path | What lives there |
| --- | --- |
| `model-router/server/` | proxy server, routing config persistence, SSE |
| `model-router/renderer/` | browser UI (no `innerHTML`, ever) |
| `model-router/data/` | bundled model catalog JSON (byte-exact, `eol=lf`) |
| `model-router/test/` | all tests (ESM `node:test`, names in Spanish) |
| `scripts/` | gates, smoke/e2e runners, factory helpers |
| `docs/` | thematic docs (architecture, testing, e2e, CI, configuration, repo-hygiene, …) |
| `.agents/skills/` | project-local agent skills (see `.agents/skills/*/SKILL.md`) |
| `.githooks/` | versioned git hooks, activated by `npm run hooks` |
| `.software-factory/` | Software Factory loop state (`state.json`, `results/`, `issues-draft.json`) |

## Commands (all exist in package.json)

| Command | Purpose |
| --- | --- |
| `npm run lint` | eslint, zero warnings allowed |
| `npm test` | full test suite (`scripts/run-tests.mjs` injects `NODE_ENV=test`) |
| `npm run check:prepush` | fast offline gate: lint + docs commands + both README checks |
| `npm run hooks` | activate the versioned hooks in `.githooks/` (opt-in, per clone) |
| `npm run smoke` | 50-check smoke test against the server |
| `npm run e2e:all` | smoke + e2e + error paths + renderer flows |
| `npm run check:readme` / `npm run check:readme:i18n` | README command-table gates (ES + EN) |
| `npm run check:docs:commands` | bans stale test prose in markdown docs |
| `npm run check:release` | release integrity (version/tag consistency) |
| `npm run check:arch-sync` | architecture doc sync gate |
| `npm run validate:workflows` | GitHub Actions workflow validation |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run goldens:check` | golden-file drift check (`npm run regen-golden` to refresh) |

Run the smallest command covering your change; escalate to `npm test` / `npm run e2e:all`
before merging. Never use raw `node --test` invocations in docs — use `npm test`.

## Conventions

- **Commits**: Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`). Agent
  commits MUST end with the trailer
  `Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>`.
- **Closing issues**: PR bodies must use English keywords (`Closes #N`, `Fixes #N`,
  `Resolves #N`) — GitHub only auto-closes with English keywords. Issues are written in
  Spanish with sections `## Contexto`, `## Tarea`, `## Criterios de aceptación`,
  `## Archivos afectados` (see [CONTRIBUTING.md](CONTRIBUTING.md)).
- **Merges**: squash-merge green PRs, then verify `MERGED` via `gh pr view N --json state`.
- **Docs**: keep `README.md` (ES) and `README.en.md` (EN) in sync; the README command
  tables are gate-checked against `package.json`. New docs go in `docs/` (Spanish is the
  house style there).
- **Semver / releases**: `feat:` → minor, `BREAKING CHANGE` → major, everything else →
  patch. Bump `package.json` + manifest, tag `vX.Y.Z`, `gh release create`, then verify
  the release is published (not draft) via the API. Procedure:
  `.agents/skills/release-round/SKILL.md`.

## Hard rules (security)

- Zero credentials/secrets in code, logs, issues, PRs or commit messages.
- No `innerHTML` in the renderer; use the existing DOM helpers.
- No `new Function()` in production code (tests evaluating distributed code excepted).
- Keep `no-store` on server responses and the existing `ClientError` hierarchy.
- The `.githooks/commit-msg` hook blocks secret-looking tokens (`ghp_`, `github_pat_`,
  `AKIA…`, `sk-ant-…`, private-key headers) and foreign review trailers (`review@local`,
  `r<N>-review`). Do not weaken it; extend `scripts/check-commit-msg.mjs` instead.

## Lessons checklist (verified in production — do not repeat)

1. **Verify against `origin/main` after `git fetch`** before reporting any gap or
   conflict. Several "findings" were false because clones were stale.
2. **Never claim merge conflicts without simulating** with `git merge-tree --write-tree`.
3. **Never copy trailers or author identities from `git log`** — 220 commits were once
   contaminated with `r11-review <review@local>` copied by agents. The commit-msg guard
   now blocks it; do not bypass it.
4. **Check references before claiming breakage**: `git grep <symbol> origin/main`.
5. **PowerShell + gh quirks**: `&&` only chains native commands (git/gh/node); use `;`
   for PowerShell. Long PR bodies via `--body-file`. `gh pr view --json body --jq ".body"`
   (`--raw` returns stubs). Use `[regex]::Matches`, not `$matches`.
6. **Session hygiene**: past ~60 tool calls in one task domain, `/compact`; at a domain
   change, `/new`. The Software Factory state in `.software-factory/` is the only source
   of truth — never chat memory.

## Software Factory loop

State lives only in `.software-factory/`. Runner:
`node ~/.copilot/extensions/software-factory/runner/sf.mjs <next|complete|status|pr> <repoPath>`.
Phases: discover → plan → grill → issues (mechanical) → implement (per dependency waves,
one `task/issue-<n>` branch each) → review (code-review + security-review subagents).
`sf.mjs complete` requires a non-empty result file in `.software-factory/results/<taskId>.md`.
Operational playbook: the `software-factory-ops` skill.

## Resumen en español

- Punto de entrada para agentes: este archivo. Convenciones de commits/issues/PRs en
  [CONTRIBUTING.md](CONTRIBUTING.md) (issues en español, keywords de cierre en inglés,
  trailer obligatorio de Copilot App).
- Gates: `npm run lint`, `npm test`, `npm run check:prepush`, `npm run e2e:all`; los hooks
  se activan con `npm run hooks` y el hook `commit-msg` bloquea secretos y trailers
  `review@local`.
- Releases: semver estricto (`feat` → minor, `BREAKING` → major, resto → patch) vía la
  skill `.agents/skills/release-round/SKILL.md`.
- Lecciones duras: verificar siempre contra `origin/main` tras `fetch`, simular
  conflictos con `git merge-tree`, nunca copiar identidades de `git log`, y el estado de
  la fábrica solo vive en `.software-factory/`.

[#936]: https://github.com/svg153/copilot-model-router/issues/936
# Copilot instructions for svg153/copilot-model-router

Read [AGENTS.md](../AGENTS.md) first: it maps the repo, lists the real gate commands,
and encodes the conventions and hard-won lessons for this project.

Non-negotiables:

- Zero runtime dependencies; Node >= 20, ESM. Only devDependency is eslint.
- No `innerHTML` in the renderer; no `new Function()` in production code.
- Keep `no-store` on server responses and the existing `ClientError` hierarchy.
- Zero credentials/secrets in code, logs, issues, PRs or commit messages.
- Conventional Commits; agent commits end with
  `Co-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>`.
- PR bodies close issues with English keywords (`Closes #N`); issues are written in
  Spanish per CONTRIBUTING.md.
- Verify every claim against `origin/main` after `git fetch`; never assert merge
  conflicts without `git merge-tree --write-tree`.
- Run the smallest gate covering the change (`npm run lint`, `npm test`,
  `npm run check:prepush`, `npm run e2e:all`); never raw `node --test` in docs.
- Releases follow strict semver via `.agents/skills/release-round/SKILL.md`.
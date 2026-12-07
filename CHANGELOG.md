# Changelog

Histórico de versiones de la extensión model-router. Todas las notas
destacadas de cada release se documentan en este archivo.
El formato sigue [Keep a Changelog](https://keepachangelog.com/es/1.1.0/).

All notable changes to the model-router extension are documented here.
This file is updated automatically by `release.yml` after every GitHub
release, so its entries mirror the published release notes.

Versiones anteriores / Older releases: [CHANGELOG-history.md](CHANGELOG-history.md).

## [1.0.172] - 2026-12-07

- ci: add wall-time budget guard to e2e script ([#591](https://github.com/svg153/copilot-model-router/pull/591))
- test: add direct unit tests for renderer-lazy (closes #585) ([#592](https://github.com/svg153/copilot-model-router/pull/592))
- test: assert distinct initial PID in routing-conflict takeover ([#593](https://github.com/svg153/copilot-model-router/pull/593))
- docs: replace obsolete audit retry loop with audit:retry workflow ([#594](https://github.com/svg153/copilot-model-router/pull/594))
- test: add direct unit tests for core-dom and core-filter-ui ([#595](https://github.com/svg153/copilot-model-router/pull/595))
- test: cover REQUEST_TIMEOUT_ERROR / REQUEST_TIMED_OUT with injected clock ([#596](https://github.com/svg153/copilot-model-router/pull/596))
- docs: add commands table to README (bilingual, #589) ([#597](https://github.com/svg153/copilot-model-router/pull/597))
- docs(server): sync 412 conflict contract with routing-lock behavior ([#598](https://github.com/svg153/copilot-model-router/pull/598))

## [1.0.171] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.170...v1.0.171).

## [1.0.170] - 2026-12-07

- docs(architecture): document body-strings.mjs contract and e2e flows 16-18 ([#574](https://github.com/svg153/copilot-model-router/pull/574))
- docs: add troubleshooting guide with common failure modes (Closes #573) ([#580](https://github.com/svg153/copilot-model-router/pull/580))
- chore: raise Dependabot open-pull-requests-limit from 5 to 10 ([#578](https://github.com/svg153/copilot-model-router/pull/578))
- Extract npm audit retry loop into testable script with unit tests ([#576](https://github.com/svg153/copilot-model-router/pull/576))
- test: process-level 412 conflict integration tests (#569) ([#575](https://github.com/svg153/copilot-model-router/pull/575))
- test(renderer): unit tests for core-* pure-logic fragments ([#577](https://github.com/svg153/copilot-model-router/pull/577))
- test: add SSE 503 backoff renderer flow (closes #572) ([#579](https://github.com/svg153/copilot-model-router/pull/579))
- test: error hygiene regression test for 5xx response sanitization ([#581](https://github.com/svg153/copilot-model-router/pull/581))

## [1.0.169] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.168...v1.0.169).

## [1.0.168] - 2026-12-07

- docs: corregir sección de seguridad del README (lock cross-process existe) ([#560](https://github.com/svg153/copilot-model-router/pull/560))
- ci(555): add timeout to spawnSync and timeout-minutes to startup-perf-gate ([#561](https://github.com/svg153/copilot-model-router/pull/561))
- test: narrow doNotMatch guard to audit step only (#558) ([#562](https://github.com/svg153/copilot-model-router/pull/562))
- feat: add critical-route coverage e2e flows (16-18) ([#563](https://github.com/svg153/copilot-model-router/pull/563))
- docs: external PR review summary round 16 (#557) ([#565](https://github.com/svg153/copilot-model-router/pull/565))
- ci: retry npm audit step to tolerate network flakes ([#564](https://github.com/svg153/copilot-model-router/pull/564))


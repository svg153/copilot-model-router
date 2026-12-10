# Changelog

Histórico de versiones de la extensión model-router. Todas las notas
destacadas de cada release se documentan en este archivo.
El formato sigue [Keep a Changelog](https://keepachangelog.com/es/1.1.0/).

All notable changes to the model-router extension are documented here.
This file is updated automatically by `release.yml` after every GitHub
release, so its entries mirror the published release notes.

Versiones anteriores / Older releases: [CHANGELOG-history.md](CHANGELOG-history.md).

## [1.0.195] - 2026-12-10

- docs: make commit-msg hook activation visible in CONTRIBUTING and READMEs (#947) ([#947](https://github.com/svg153/copilot-model-router/pull/947))
- docs: ES/EN heading-parity gate for thematic docs + CI step (#948) ([#948](https://github.com/svg153/copilot-model-router/pull/948))
- a11y wave 2: focus, ARIA and contrast in Routers, History and Health panels (#944) ([#949](https://github.com/svg153/copilot-model-router/pull/949))
- ci: exact per-round PR collection and trailing newline in round-summary (#945) ([#950](https://github.com/svg153/copilot-model-router/pull/950))
- feat(release): SHA256 integrity for release assets (#946 area) ([#951](https://github.com/svg153/copilot-model-router/pull/951))
- test(a11y): structural role/label/focus sweep for renderer panels (#946) ([#952](https://github.com/svg153/copilot-model-router/pull/952))
- test(e2e): import routing.json flow (dry-run -> apply -> 412) and Historial restore (#940) ([#953](https://github.com/svg153/copilot-model-router/pull/953))
- perf(renderer): recorte del bundle eager con guard de presupuesto (issue #942) ([#954](https://github.com/svg153/copilot-model-router/pull/954))
- feat: model comparator (cost/latency) using the latency probe (issue #943) ([#955](https://github.com/svg153/copilot-model-router/pull/955))

## [1.0.194] - 2026-12-10

- No pull requests recorded in the release notes.

## [1.0.193] - 2026-12-09

- chore: deuda cosmética r34 (JSDoc + indentación) ([#901](https://github.com/svg153/copilot-model-router/pull/901))
- fix: gate assertNoPromptUnsafe cubre profile.routing.activeRouter (#892) ([#902](https://github.com/svg153/copilot-model-router/pull/902))
- chore(release): resync lockfile and CHANGELOG for v1.0.192 ([#903](https://github.com/svg153/copilot-model-router/pull/903))
- feat: wiring failoverTrail servidor→UI (#889) ([#904](https://github.com/svg153/copilot-model-router/pull/904))
- feat: playground de decision de router (dry-run) ([#905](https://github.com/svg153/copilot-model-router/pull/905))
- fix(renderer): a11y labels on selects, bilingual search placeholder, README ES residuals ([#906](https://github.com/svg153/copilot-model-router/pull/906))
- perf(bench): align linux startup-bench baseline with the real CI job runtime ([#907](https://github.com/svg153/copilot-model-router/pull/907))
- feat(persistence): durable routing decision history with cap (#898) ([#908](https://github.com/svg153/copilot-model-router/pull/908))
- test(e2e): round-34 features over real HTTP — drift, failover decide, journey (issue #900) ([#909](https://github.com/svg153/copilot-model-router/pull/909))
- feat(renderer): responsive media query for Routers/Comparativa tabs (#893) ([#910](https://github.com/svg153/copilot-model-router/pull/910))
- perf(routing): caché de normalización del catálogo con TTL (#894) ([#911](https://github.com/svg153/copilot-model-router/pull/911))
- feat(routers): panel de salud de routers — drift + último failover + pins + métricas (#890) ([#912](https://github.com/svg153/copilot-model-router/pull/912))
- feat(server): export JSON del failover trail/histórico para análisis offline (#891) ([#913](https://github.com/svg153/copilot-model-router/pull/913))

## [1.0.192] - 2026-12-09

- perf(bench): routing-resolution y HTTP round-trip latency budgets (issue #880) ([#888](https://github.com/svg153/copilot-model-router/pull/888))
- docs: document fallbackOrder editing UI and failover observability in README ES+EN (issue #881) ([#887](https://github.com/svg153/copilot-model-router/pull/887))
- fix(workflow): emit servedBy/fallbackUsed on routerDecide failure path (issue #876) ([#886](https://github.com/svg153/copilot-model-router/pull/886))
- feat(routing): opt-in stale model-id drift detection (issue #878) ([#885](https://github.com/svg153/copilot-model-router/pull/885))
- feat: surface failover trail (servedBy/fallbackUsed/attempts) in renderer ([#883](https://github.com/svg153/copilot-model-router/pull/883))
- feat(profiles): prompt-safety validation on router profile import/export (issue #879) ([#884](https://github.com/svg153/copilot-model-router/pull/884))
- fix(workflow): routerDecide fails over on the decided router's fallbackOrder (#875) ([#882](https://github.com/svg153/copilot-model-router/pull/882))

## [1.0.191] - 2026-12-09

- No pull requests recorded in the release notes.

## [1.0.190] - 2026-12-09

- No pull requests recorded in the release notes.


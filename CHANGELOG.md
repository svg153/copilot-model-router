# Changelog

Histórico de versiones de la extensión model-router. Todas las notas
destacadas de cada release se documentan en este archivo.
El formato sigue [Keep a Changelog](https://keepachangelog.com/es/1.1.0/).

All notable changes to the model-router extension are documented here.
This file is updated automatically by `release.yml` after every GitHub
release, so its entries mirror the published release notes.

Versiones anteriores / Older releases: [CHANGELOG-history.md](CHANGELOG-history.md).

## [1.0.185] - 2026-12-08

- feat(server): bulk export/import of routers with selection (#750) ([#759](https://github.com/svg153/copilot-model-router/pull/759))
- feat(routers): import preview diff before confirming (#747) ([#758](https://github.com/svg153/copilot-model-router/pull/758))
- feat(server): sliding-window rate limit for token POSTs (#751) ([#756](https://github.com/svg153/copilot-model-router/pull/756))
- feat(renderer): router priority reorder with up/down buttons and persistence (#746) ([#755](https://github.com/svg153/copilot-model-router/pull/755))
- a11y(renderer): focus trap and restore in modals (#749) ([#754](https://github.com/svg153/copilot-model-router/pull/754))
- feat(server): machine error codes for guards, 404 and vendor failures (#748) ([#753](https://github.com/svg153/copilot-model-router/pull/753))
- test(e2e): dedicated error-path suite for import flows (#745) ([#752](https://github.com/svg153/copilot-model-router/pull/752))
- fix(e2e): align 403 guard assertion with machine error codes (#757)

## [1.0.184] - 2026-12-08

- chore: pin Node runtime for local dev via .nvmrc (#738) ([#740](https://github.com/svg153/copilot-model-router/pull/740))
- fix(test): quote the test glob so Node 22 runners work (#734) ([#741](https://github.com/svg153/copilot-model-router/pull/741))
- chore: refresh model data snapshot ([#614](https://github.com/svg153/copilot-model-router/pull/614))
- a11y(renderer): tablist con roving tabindex y teclado en la guía del cliente (#737) ([#742](https://github.com/svg153/copilot-model-router/pull/742))
- perf(tests): parallelize isolated test runner with bounded worker pool (#735) ([#743](https://github.com/svg153/copilot-model-router/pull/743))
- feat: per-router JSON export/import with strict validation (#736) ([#744](https://github.com/svg153/copilot-model-router/pull/744))

## [1.0.183] - 2026-12-08

- fix(core): canonicalize no colapsa referencias compartidas no-ciclicas ([#732](https://github.com/svg153/copilot-model-router/pull/732))
- test(server): acotar el scanner de SERVER_CODES a server/ + modulos compartidos ([#728](https://github.com/svg153/copilot-model-router/pull/728))
- fix(ci): document exact sse.mjs layering rule enforced by check-arch-sync ([#729](https://github.com/svg153/copilot-model-router/pull/729))
- docs: add troubleshooting guide entry to client guide ([#730](https://github.com/svg153/copilot-model-router/pull/730))
- test(e2e): cubrir la inyeccion de catalogo pre-resuelto en las rutas (#725) ([#731](https://github.com/svg153/copilot-model-router/pull/731))
- perf(core): memoize stableContextKey with WeakMap ([#733](https://github.com/svg153/copilot-model-router/pull/733))

## [1.0.182] - 2026-12-08

- fix(server): add code field to 412 responses for i18n mapping ([#692](https://github.com/svg153/copilot-model-router/pull/692))
- security(server): sanitize U+2028/2029 and wrap orchestration.summary ([#693](https://github.com/svg153/copilot-model-router/pull/693))
- test(persistence): writeAtomic concurrency test under concurrent writers ([#694](https://github.com/svg153/copilot-model-router/pull/694))
- ci: explicit least-privilege job permissions in workflows ([#695](https://github.com/svg153/copilot-model-router/pull/695))
- fix(server): include providerLabels in single-flight coalescing key ([#696](https://github.com/svg153/copilot-model-router/pull/696))
- fix(persistence): move profile import rollback inside routing lock ([#697](https://github.com/svg153/copilot-model-router/pull/697))
- docs: architecture-code sync check for README references ([#699](https://github.com/svg153/copilot-model-router/pull/699))
- test(e2e): profile import failure with verified rollback ([#701](https://github.com/svg153/copilot-model-router/pull/701))
- security(server): no echo of user input in router-not-found error ([#698](https://github.com/svg153/copilot-model-router/pull/698))
- refactor(server): migrate remaining localized error messages to code+i18n pattern ([#700](https://github.com/svg153/copilot-model-router/pull/700))
- fix(ci): repair stale e2e-errors flow-5 assertion and run the suite in CI ([#702](https://github.com/svg153/copilot-model-router/pull/702))
- security(server): no-echo of profile.version in import 400 payload ([#713](https://github.com/svg153/copilot-model-router/pull/713))
- fix(server): neutral EN fallback message in unsafe-name branch ([#714](https://github.com/svg153/copilot-model-router/pull/714))
- test(server): derive SERVER_CODES from source instead of hand-maintained list ([#715](https://github.com/svg153/copilot-model-router/pull/715))
- fix(server): ship fixed neutral wire text on 412 revision conflicts ([#716](https://github.com/svg153/copilot-model-router/pull/716))
- refactor(core): recursive key ordering in stableContextKey ([#717](https://github.com/svg153/copilot-model-router/pull/717))
- test(docs): extender check-arch-sync a docs/architecture/* (#708) ([#718](https://github.com/svg153/copilot-model-router/pull/718))
- test(e2e): explicit postMessage/SSE message contract with validator and defensive renderer fallback (#711) ([#719](https://github.com/svg153/copilot-model-router/pull/719))
- perf(server): resolve catalog outside the routing lock + static isSafeRouterName gate ([#720](https://github.com/svg153/copilot-model-router/pull/720))
- test(docs): gate README↔package.json command parity in check-readme-i18n ([#721](https://github.com/svg153/copilot-model-router/pull/721))

## [1.0.181] - 2026-12-08

- fix(server): serialize /routers/apply under the cross-process lock ([#648](https://github.com/svg153/copilot-model-router/pull/648))
- test: make fs-error injection suites deterministic on Windows (#634) ([#649](https://github.com/svg153/copilot-model-router/pull/649))
- fix(persistence): atomic router undo snapshot + integrity-checked restore ([#651](https://github.com/svg153/copilot-model-router/pull/651))
- perf(server): coalescer peticiones concurrentes de catálogo (single-flight) ([#650](https://github.com/svg153/copilot-model-router/pull/650))
- fix(persistence): swap-back de .bak en undoRouting con writeAtomic (#639) ([#652](https://github.com/svg153/copilot-model-router/pull/652))
- feat(renderer): sincronizar tema del panel con color tokens de VS Code ([#653](https://github.com/svg153/copilot-model-router/pull/653))
- feat(server): per-provider kill-switch to degrade gracefully (#643) ([#654](https://github.com/svg153/copilot-model-router/pull/654))
- feat(server): routing profile export/import with secret sanitization ([#655](https://github.com/svg153/copilot-model-router/pull/655))
- fix(ci): correct release.yml step indent (releases pipeline) (#656) ([#657](https://github.com/svg153/copilot-model-router/pull/657))
- ci: gate de validación estricta de workflows YAML ([#672](https://github.com/svg153/copilot-model-router/pull/672))
- docs: sincronizar README/docs round 22 ([#673](https://github.com/svg153/copilot-model-router/pull/673))
- fix(persistence): cache de enrichment con writeAtomic ([#670](https://github.com/svg153/copilot-model-router/pull/670))
- fix(persistence): RENAME_MARKER con writeAtomic ([#671](https://github.com/svg153/copilot-model-router/pull/671))
- fix(persistence): atomic profile import between routing and routers (#663) ([#675](https://github.com/svg153/copilot-model-router/pull/675))
- security(server): sanitize and schema-check workflow prompts (#665) ([#676](https://github.com/svg153/copilot-model-router/pull/676))
- feat(renderer): end-to-end error i18n via stable server codes ([#678](https://github.com/svg153/copilot-model-router/pull/678))
- a11y(renderer): tab bar role=tablist/tab and keyboard navigation ([#677](https://github.com/svg153/copilot-model-router/pull/677))
- feat(renderer): estimated cost per model and router in the Bench tab ([#680](https://github.com/svg153/copilot-model-router/pull/680))
- fix(server): single-flight key includes refresh flag (#662) ([#674](https://github.com/svg153/copilot-model-router/pull/674))
- fix(server): align pin validation with unfiltered catalog under kill-switch ([#681](https://github.com/svg153/copilot-model-router/pull/681))
- test(e2e): dedicated error-path suite (412, undo, catalog outage, apply under lock) ([#679](https://github.com/svg153/copilot-model-router/pull/679))




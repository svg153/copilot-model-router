# Changelog history

Histórico de las versiones anteriores a las que recoge [CHANGELOG.md](CHANGELOG.md).
`release.yml` mueve aquí, sin cambios, las secciones que salen de ese archivo.

Releases older than the ones listed in [CHANGELOG.md](CHANGELOG.md). `release.yml`
moves the sections that drop out of that file here, unchanged.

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

## [1.0.189] - 2026-12-09

- No pull requests recorded in the release notes.

## [1.0.188] - 2026-12-08

- No pull requests recorded in the release notes.

## [1.0.187] - 2026-12-08

- No pull requests recorded in the release notes.

## [1.0.186] - 2026-12-08

- No pull requests recorded in the release notes.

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



## [1.0.180] - 2026-12-07

- docs: clarify historical 88/84/82 floors in testing-ci.md ([#644](https://github.com/svg153/copilot-model-router/pull/644))
- test: add aggregated e2e:all script (smoke + e2e + renderer flows) ([#645](https://github.com/svg153/copilot-model-router/pull/645))
- ci: surface coverage gate margins and warn under 2pt (#633) ([#646](https://github.com/svg153/copilot-model-router/pull/646))
- ci: batch auto-releases per merge window ([#647](https://github.com/svg153/copilot-model-router/pull/647))

## [1.0.179] - 2026-12-07

- test(hygiene): add temp-dir cleanup to undo-commands tests ([#628](https://github.com/svg153/copilot-model-router/pull/628))

## [1.0.178] - 2026-12-07

- ci: raise branch coverage floor to 85 (#619) ([#631](https://github.com/svg153/copilot-model-router/pull/631))

## [1.0.177] - 2026-12-07

- docs(server): remove ghost health/ comment in routes.mjs ([#626](https://github.com/svg153/copilot-model-router/pull/626))
- docs(e2e): document E2E_TIMEOUT_MS env var ([#627](https://github.com/svg153/copilot-model-router/pull/627))
- test(server): direct unit tests for tokenMatches ([#623](https://github.com/svg153/copilot-model-router/pull/623))
- test(scripts): cover run-tests-isolated.mjs ([#625](https://github.com/svg153/copilot-model-router/pull/625))
- test(server): cover MAX_BODY_BYTES / readBody rejection path ([#629](https://github.com/svg153/copilot-model-router/pull/629))
- docs(ci): fix obsolete 88/84/82 coverage floor comments ([#624](https://github.com/svg153/copilot-model-router/pull/624))

## [1.0.176] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.175...v1.0.176).

## [1.0.175] - 2026-12-07

- fix: correct obsolete engines comments in workflow comments (>=20 -> >=22) ([#607](https://github.com/svg153/copilot-model-router/pull/607))
- test: replace source-regex assertion with behavioral rename checks (#600) ([#608](https://github.com/svg153/copilot-model-router/pull/608))
- test: add direct unit tests for undo-commands.mjs ([#609](https://github.com/svg153/copilot-model-router/pull/609))
- test: add direct unit tests for persistence leaf modules (#602) ([#610](https://github.com/svg153/copilot-model-router/pull/610))
- test: cover run-tests.mjs NODE_ENV injection and smoke.mjs gate ([#611](https://github.com/svg153/copilot-model-router/pull/611))
- docs: document MODEL_ROUTER_DATA_OUT in configuration.md env vars table ([#612](https://github.com/svg153/copilot-model-router/pull/612))
- test(install): cover backup/restore in CI and fix cross-platform path ([#613](https://github.com/svg153/copilot-model-router/pull/613))

## [1.0.174] - 2026-12-07

- Raise coverage floors after round 18 re-measurement (#590) ([#599](https://github.com/svg153/copilot-model-router/pull/599))

## [1.0.173] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.172...v1.0.173).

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

## [1.0.167] - 2026-12-07

- refactor: extract the body i18n HTML to renderer/body-strings.mjs (Closes #460) ([#508](https://github.com/svg153/copilot-model-router/pull/508))

## [1.0.166] - 2026-12-07

- docs: rotate CHANGELOG, keep the last 5 releases (Closes #463) ([#506](https://github.com/svg153/copilot-model-router/pull/506))

## [1.0.165] - 2026-12-07

- chore: refresh model data snapshot ([#511](https://github.com/svg153/copilot-model-router/pull/511))

## [1.0.164] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.163...v1.0.164).

## [1.0.163] - 2026-12-07

- refactor(scripts): unified structured parser for release notes and changelog ([#552](https://github.com/svg153/copilot-model-router/pull/552))
- feat(ci): server startup performance gate (#544) ([#553](https://github.com/svg153/copilot-model-router/pull/553))

## [1.0.162] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.161...v1.0.162).

## [1.0.161] - 2026-12-07

- docs: mention cleanup-task-branches.mjs in repo-hygiene README rows (ES/EN) ([#545](https://github.com/svg153/copilot-model-router/pull/545))
- test(release-integrity): guard lock-sync against missing root packages entry ([#546](https://github.com/svg153/copilot-model-router/pull/546))
- fix(routing-lock): never unlink a lock release() cannot attribute (TOCTOU) ([#547](https://github.com/svg153/copilot-model-router/pull/547))
- fix(server): update 412 conflict message after reliable cross-process detection ([#548](https://github.com/svg153/copilot-model-router/pull/548))
- feat: squash-aware detection for obsolete task/* branches (#536) ([#549](https://github.com/svg153/copilot-model-router/pull/549))
- ci: add npm audit --audit-level=high supply-chain gate ([#551](https://github.com/svg153/copilot-model-router/pull/551))
- test(renderer): static XSS-sink guard beyond dot notation ([#550](https://github.com/svg153/copilot-model-router/pull/550))

## [1.0.160] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.159...v1.0.160).

## [1.0.159] - 2026-12-07

- ci: run release-integrity tests in the unit test suite ([#525](https://github.com/svg153/copilot-model-router/pull/525))
- ESLint: ban innerHTML/outerHTML/insertAdjacentHTML in the renderer (regression guard) ([#527](https://github.com/svg153/copilot-model-router/pull/527))
- fix(release): keep package-lock.json version in sync with package.json ([#528](https://github.com/svg153/copilot-model-router/pull/528))
- feat: cleanup script for obsolete task/* branches and worktrees (#518) ([#531](https://github.com/svg153/copilot-model-router/pull/531))
- Add cross-process file lock for routing.json ([#534](https://github.com/svg153/copilot-model-router/pull/534))

## [1.0.158] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.157...v1.0.158).

## [1.0.157] - 2026-12-07

- test: add npm run test:isolated (one process per test file) ([#532](https://github.com/svg153/copilot-model-router/pull/532))
- Expand checkJs typecheck scope to model-router/server/ ([#533](https://github.com/svg153/copilot-model-router/pull/533))

## [1.0.156] - 2026-12-07

- docs: sync README ES/EN doc tables post round 13 ([#529](https://github.com/svg153/copilot-model-router/pull/529))
- Vendor: pin SHA-256 checksums for committed three.js binaries ([#526](https://github.com/svg153/copilot-model-router/pull/526))
- test(e2e): cover #516 audit gaps — failed-apply undo, empty-catalog pins, invalid bodies, sanitized 500 ([#530](https://github.com/svg153/copilot-model-router/pull/530))
- test: structural (non-cosmetic) renderer test + documented regen ritual (#524) ([#535](https://github.com/svg153/copilot-model-router/pull/535))

## [1.0.155] - 2026-12-07

- feat: JSDoc @typedef + checkJs for routing/ and persistence/ ([#513](https://github.com/svg153/copilot-model-router/pull/513))

## [1.0.154] - 2026-12-07

- feat: centralizar variables de entorno (Closes #495) ([#507](https://github.com/svg153/copilot-model-router/pull/507))
- docs: document new Function() pattern (Closes #497) ([#502](https://github.com/svg153/copilot-model-router/pull/502))
- ci: sleep between retries (Closes #496) ([#503](https://github.com/svg153/copilot-model-router/pull/503))
- docs: split architecture.md into thematic files (Closes #498) ([#504](https://github.com/svg153/copilot-model-router/pull/504))
- refactor: consolidate renderer client-* modules (Closes #500) ([#509](https://github.com/svg153/copilot-model-router/pull/509))
- test: add SDK contract tests ([#510](https://github.com/svg153/copilot-model-router/pull/510))

## [1.0.153] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.151...v1.0.153).

## [1.0.152] - 2026-12-07

- refactor: dividir styles.mjs y client-scene.mjs con split verbatim (#476, #480)
- fix: undo/apply-router error handling y race condition 500-post-persist (#481)
- security: CSP fail-closed, remove unsafe-inline fallback (#484)
- security: mover token SSE del query param al header Authorization (#477)
- test: golden masters para catalog filter, no-CORS enforcement, ClientError propagation (#482, #483, #485)
- refactor: rename styles-constants-2 a styles-modals (#486)
- docs: architecture.md refresh post-split (#487)
- ci: endurecer puerta de cobertura y fijar NODE_ENV=test (#479, #488)
- fix: lint errors y aislamiento de tests (#491, #493)
## [1.0.151] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.150...v1.0.151).

## [1.0.150] - 2026-12-07

- ci: endurecer la puerta de cobertura frente a la fragilidad del Node 22 pin (#469) ([#479](https://github.com/svg153/copilot-model-router/pull/479))
- security: doble gate de seams FS — NODE_ENV=test requerido (COPILOT_ROUTER_FS_INJECTION/FSYNC) ([#475](https://github.com/svg153/copilot-model-router/pull/475))
- refactor: dividir styles.mjs (504) y client-routers.mjs (469) ([#480](https://github.com/svg153/copilot-model-router/pull/480))
- refactor: split enrichment.mjs into sub-modules ([#474](https://github.com/svg153/copilot-model-router/pull/474))
- security: mover token SSE del query param al header Authorization (cliente fetch-based) (#467) ([#477](https://github.com/svg153/copilot-model-router/pull/477))
- refactor: dividir client-scene.mjs y undo-stack.mjs con split verbatim ([#476](https://github.com/svg153/copilot-model-router/pull/476))
- fix(ci): fijar NODE_ENV=test en test.yml y release.yml para tests de seams ([#488](https://github.com/svg153/copilot-model-router/pull/488))
- fix(ci): resolve 18 lint errors (eol-last, re-exports, no-undef) (#482) ([#491](https://github.com/svg153/copilot-model-router/pull/491))
- test: isolate pin-healing test (Closes #485) ([#493](https://github.com/svg153/copilot-model-router/pull/493))
- security: CSP fail-closed (Closes #484) ([#490](https://github.com/svg153/copilot-model-router/pull/490))
- fix: registrar breaking change SSE (#477) en CHANGELOG + corregir indentación package.json ([#489](https://github.com/svg153/copilot-model-router/pull/489))
- refactor: rename styles-constants-2 to styles-modals (Closes #486) ([#492](https://github.com/svg153/copilot-model-router/pull/492))
- docs: refresh architecture.md post-split (Closes #487) ([#494](https://github.com/svg153/copilot-model-router/pull/494))

## [1.0.149] - 2026-12-07

- **BREAKING**: security: Token SSE migrado de query param (?token=) a Authorization: Bearer header; el query param legacy `?token=` deliberadamente NO se lee y ahora responde 403 ([#477](https://github.com/svg153/copilot-model-router/pull/477))
- docs: decidir y documentar la estrategia de peso de models-enriched.json ([#478](https://github.com/svg153/copilot-model-router/pull/478))

## [1.0.148] - 2026-12-07

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.147...v1.0.148).

## [1.0.147] - 2026-12-07

- ci: script de poda de ramas (#459) ([#471](https://github.com/svg153/copilot-model-router/pull/471))
- CSP sin unsafe-inline con hashes SHA-256 (#464) ([#473](https://github.com/svg153/copilot-model-router/pull/473))

## [1.0.146] - 2026-12-07

- refactor: dividir routing-core.mjs en modulos por dominio ([#458](https://github.com/svg153/copilot-model-router/pull/458))

## [1.0.145] - 2026-12-06

- refactor: dividir release-integrity.test.mjs por dominio ([#455](https://github.com/svg153/copilot-model-router/pull/455))

## [1.0.144] - 2026-12-06

- refactor: dividir client-core.mjs en módulos ([#456](https://github.com/svg153/copilot-model-router/pull/456))

## [1.0.143] - 2026-12-06

- refactor: dividir build-data.mjs en pasos por responsabilidad ([#454](https://github.com/svg153/copilot-model-router/pull/454))

## [1.0.142] - 2026-12-06

- chore: refresh model data snapshot ([#453](https://github.com/svg153/copilot-model-router/pull/453))

## [1.0.141] - 2026-12-06

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.140...v1.0.141).

## [1.0.140] - 2026-12-06

- chore: regla eol-last y diagnóstico !cancelled() en coverage-node-gate ([#449](https://github.com/svg153/copilot-model-router/pull/449))
- ci: eliminar actions: write de refresh-data.yml ([#450](https://github.com/svg153/copilot-model-router/pull/450))
- ci: arreglar generador de release notes y backfill CHANGELOG 1.0.136 ([#451](https://github.com/svg153/copilot-model-router/pull/451))
- docs: corregir prosa obsoleta de cobertura Node 26 en testing-ci.md ([#452](https://github.com/svg153/copilot-model-router/pull/452))

## [1.0.139] - 2026-12-06

- chore: refresh model data snapshot ([#439](https://github.com/svg153/copilot-model-router/pull/439))

## [1.0.138] - 2026-12-06

- ci: promote Node 26 coverage leg to gate on 3-run data (#429) ([#440](https://github.com/svg153/copilot-model-router/pull/440))

## [1.0.137] - 2026-12-06

- ci: pin GitHub Actions to full SHAs + anti-regression guard ([#438](https://github.com/svg153/copilot-model-router/pull/438))

## [1.0.136] - 2026-12-06

- ci: expand release paths to scripts and document policy (#427) ([#434](https://github.com/svg153/copilot-model-router/pull/434))
- test: guard for docs section cross-references in comments (#426) ([#435](https://github.com/svg153/copilot-model-router/pull/435))
- refactor: split enrichment test suite by group (#431) ([#436](https://github.com/svg153/copilot-model-router/pull/436))
- refactor: split e2e suite into domain modules (#430) ([#437](https://github.com/svg153/copilot-model-router/pull/437))

## [1.0.135] - 2026-12-06

- ci: cover npm ecosystem in dependabot ([#432](https://github.com/svg153/copilot-model-router/pull/432))
- ci: surface Node 26 coverage-leg degradation as warning (#425) ([#433](https://github.com/svg153/copilot-model-router/pull/433))
- ci: expand release paths to scripts and document policy (#427) ([#434](https://github.com/svg153/copilot-model-router/pull/434))
- test: guard for docs section cross-references in comments (#426) ([#435](https://github.com/svg153/copilot-model-router/pull/435))
- refactor: split enrichment test suite by group (#431) ([#436](https://github.com/svg153/copilot-model-router/pull/436))
- refactor: split e2e suite into domain modules (#430) ([#437](https://github.com/svg153/copilot-model-router/pull/437))

## [1.0.134] - 2026-12-06

- ci: informational Node 26 coverage leg + margin over floors (#414) ([#422](https://github.com/svg153/copilot-model-router/pull/422))
- docs: fix section reference in timing test comment ([#423](https://github.com/svg153/copilot-model-router/pull/423))

## [1.0.133] - 2026-12-06

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.132...v1.0.133).

## [1.0.132] - 2026-12-06

- ci: guard Node >= 21 para test:coverage (glob no expandido en Node 20) ([#421](https://github.com/svg153/copilot-model-router/pull/421))
- docs+tests: timing-budget policy for timer-sensitive tests ([#420](https://github.com/svg153/copilot-model-router/pull/420))

## [1.0.131] - 2026-12-06

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.130...v1.0.131).

## [1.0.130] - 2026-12-06

- ci: modernize Node matrix (drop EOL 20, add 24) ([#418](https://github.com/svg153/copilot-model-router/pull/418))
- ci: require alias targets to exist in models ([#417](https://github.com/svg153/copilot-model-router/pull/417))
- test: validate every literal file token after 'node', not just the first ([#419](https://github.com/svg153/copilot-model-router/pull/419))

## [1.0.129] - 2026-12-06

- ci: coverage regression gate with documented floors ([#410](https://github.com/svg153/copilot-model-router/pull/410))

## [1.0.128] - 2026-12-06

- ci: validate models-enriched.json schema in refresh workflow ([#405](https://github.com/svg153/copilot-model-router/pull/405))
- docs: document pin validation 400 and e2e:renderer auto-collection ([#409](https://github.com/svg153/copilot-model-router/pull/409))

## [1.0.127] - 2026-12-06

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.126...v1.0.127).

## [1.0.126] - 2026-12-06

- test: HTTP integration for 400 rejection of invalid model pins ([#406](https://github.com/svg153/copilot-model-router/pull/406))
- test: e2e coverage for 412 precondition conflicts and GET /catalog ([#407](https://github.com/svg153/copilot-model-router/pull/407))
- test: unit + persistence guards for isSafeRouterName boundary cases ([#408](https://github.com/svg153/copilot-model-router/pull/408))

## [1.0.125] - 2026-12-06

- test: guard that npm script file references exist (#398) ([#404](https://github.com/svg153/copilot-model-router/pull/404))

## [1.0.124] - 2026-12-06

- chore: refresh model data snapshot ([#391](https://github.com/svg153/copilot-model-router/pull/391))

## [1.0.123] - 2026-12-06

- docs: add CONTRIBUTING.md with commit separation guide (#386) ([#395](https://github.com/svg153/copilot-model-router/pull/395))
- test: ampliar cobertura e2e con flujos completos (#387) ([#396](https://github.com/svg153/copilot-model-router/pull/396))

## [1.0.122] - 2026-12-06

- chore: use glob pattern in e2e:renderer script ([#389](https://github.com/svg153/copilot-model-router/pull/389))
- ci: add test-packaging.mjs to refresh workflow inline suite ([#390](https://github.com/svg153/copilot-model-router/pull/390))
- fix(ci): restore renderer-flows target in e2e:renderer script ([#394](https://github.com/svg153/copilot-model-router/pull/394))
- fix(routing): validate model pins against the catalog on save ([#392](https://github.com/svg153/copilot-model-router/pull/392))

## [1.0.121] - 2026-12-06

- feat(path-contained): harden containment with realpath (symlinks) ([#381](https://github.com/svg153/copilot-model-router/pull/381))

## [1.0.120] - 2026-12-06

- chore: refresh model data snapshot ([#366](https://github.com/svg153/copilot-model-router/pull/366))

## [1.0.119] - 2026-12-06

- ci: add informational test coverage step (#374) ([#378](https://github.com/svg153/copilot-model-router/pull/378))
- fix(ci): run test suite inline in refresh-data instead of dispatching test.yml (#375) ([#379](https://github.com/svg153/copilot-model-router/pull/379))
- refactor: split renderer-flows.test.mjs into per-flow test files ([#380](https://github.com/svg153/copilot-model-router/pull/380))

## [1.0.118] - 2026-12-05

- refactor: unify path-containment helpers into shared scripts/lib/path-contained.mjs ([#377](https://github.com/svg153/copilot-model-router/pull/377))

## [1.0.117] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.116...v1.0.117).

## [1.0.116] - 2026-12-05

- ci: add internal markdown link checker for docs/ closes #350 ([#357](https://github.com/svg153/copilot-model-router/pull/357))
- docs: correct module count in testing-ci.md (eight -> ten) ([#362](https://github.com/svg153/copilot-model-router/pull/362))
- Add containment check to check-links.mjs (path traversal defense) ([#363](https://github.com/svg153/copilot-model-router/pull/363))
- fix(build-data): robust path containment validation ([#364](https://github.com/svg153/copilot-model-router/pull/364))
- fix(server): guarantee SSE heartbeat cleanup on every exit path (#360) ([#365](https://github.com/svg153/copilot-model-router/pull/365))

## [1.0.115] - 2026-12-05

- docs: fix 5 broken intra-docs links (docs/ path bug) ([#354](https://github.com/svg153/copilot-model-router/pull/354))
- docs: fix 5 stale build-data.mjs line citations in threat model §7 ([#353](https://github.com/svg153/copilot-model-router/pull/353))
- docs: fix broken backtick in README.md and stale comment in renderer-flows.test ([#355](https://github.com/svg153/copilot-model-router/pull/355))
- e2e: make client module count dynamic (>= 10) closes #352 ([#356](https://github.com/svg153/copilot-model-router/pull/356))

## [1.0.114] - 2026-12-05

- chore: refresh model data snapshot ([#344](https://github.com/svg153/copilot-model-router/pull/344))

## [1.0.113] - 2026-12-05

- docs: split the monolithic READMEs into modular bilingual docs (#337) ([#346](https://github.com/svg153/copilot-model-router/pull/346))
- refactor(renderer): extract SSE and modal units from client-actions ([#345](https://github.com/svg153/copilot-model-router/pull/345))

## [1.0.112] - 2026-12-05

- test(e2e): cover per-agent model pin persisted + honored (#335) ([#343](https://github.com/svg153/copilot-model-router/pull/343))

## [1.0.111] - 2026-12-05

- ci: enforce golden-file sync + regen docs ([#340](https://github.com/svg153/copilot-model-router/pull/340))
- docs(security): refresh-data threat model ([#341](https://github.com/svg153/copilot-model-router/pull/341))
- fix(persistence): guard JSON.parse on untrusted input ([#342](https://github.com/svg153/copilot-model-router/pull/342))

## [1.0.110] - 2026-12-05

- chore: refresh model data snapshot ([#332](https://github.com/svg153/copilot-model-router/pull/332))

## [1.0.109] - 2026-12-05

- fix(scripts): publishedAt fallback should be specific, not null ([#331](https://github.com/svg153/copilot-model-router/pull/331))

## [1.0.108] - 2026-12-05

- fix(ci): add actions:write permission to refresh-data.yml dispatch ([#327](https://github.com/svg153/copilot-model-router/pull/327))
- fix(scripts): ghJson must not receive -q flags ([#329](https://github.com/svg153/copilot-model-router/pull/329))

## [1.0.107] - 2026-12-05

- fix(server): reset renderer-lazy cache on import rejection ([#328](https://github.com/svg153/copilot-model-router/pull/328))

## [1.0.106] - 2026-12-05

- test(routing-core): add integration tests for critical module ([#330](https://github.com/svg153/copilot-model-router/pull/330))

## [1.0.105] - 2026-12-05

- chore: refresh model data snapshot ([#317](https://github.com/svg153/copilot-model-router/pull/317))

## [1.0.104] - 2026-12-05

- test(persistence): error recovery tests for routing.json (ENOSPC/EACCES/EPERM) ([#318](https://github.com/svg153/copilot-model-router/pull/318))

## [1.0.103] - 2026-12-05

- ci: run test suite on refresh-data PRs before merge (#311) ([#316](https://github.com/svg153/copilot-model-router/pull/316))
- perf(server): add startup profiling and lazy-load renderer ([#319](https://github.com/svg153/copilot-model-router/pull/319))

## [1.0.102] - 2026-12-05

- feat(enrichment): retry catalog fetches with exponential backoff (#307) ([#315](https://github.com/svg153/copilot-model-router/pull/315))

## [1.0.101] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.100...v1.0.101).

## [1.0.100] - 2026-12-05

- docs: reflect round-14 server modularization in architecture docs ([#312](https://github.com/svg153/copilot-model-router/pull/312))
- test: add integration tests for server routes, sse and persistence modules ([#313](https://github.com/svg153/copilot-model-router/pull/313))
- Auto-generate release notes from PR titles and issue labels ([#314](https://github.com/svg153/copilot-model-router/pull/314))

## [1.0.99] - 2026-12-05

- chore: refresh model data snapshot ([#286](https://github.com/svg153/copilot-model-router/pull/286))

## [1.0.98] - 2026-12-05

- refactor(server): modularize server.mjs into routes/sse/persistence (#294) ([#304](https://github.com/svg153/copilot-model-router/pull/304))

## [1.0.97] - 2026-12-05

- refactor(scripts): make checkReleaseIntegrity pure (PR #301 review follow-up) ([#303](https://github.com/svg153/copilot-model-router/pull/303))

## [1.0.96] - 2026-12-05

- fix(ci): wire manifest.pin.json into refresh-data pipeline ([#296](https://github.com/svg153/copilot-model-router/pull/296))
- Add server lifecycle integration test (save/apply/undo/pin/catalog) ([#300](https://github.com/svg153/copilot-model-router/pull/300))
- refactor(scripts): split check-release-integrity into modular components (#295) ([#301](https://github.com/svg153/copilot-model-router/pull/301))
- feat(enrichment): make model fallback transitions visible (#292) ([#302](https://github.com/svg153/copilot-model-router/pull/302))

## [1.0.95] - 2026-12-05

- docs: document 408 timeout, manifest pin and integrity schedule ([#298](https://github.com/svg153/copilot-model-router/pull/298))
- fix(ci): capture exit code under errexit in integrity-schedule ([#297](https://github.com/svg153/copilot-model-router/pull/297))
- docs(server): document idle-only timeout semantics + add slow-drip test ([#299](https://github.com/svg153/copilot-model-router/pull/299))

## [1.0.94] - 2026-12-05

- fix(release): correct version-source comment and add exemptionSummary to scoped success (#276) ([#287](https://github.com/svg153/copilot-model-router/pull/287))

## [1.0.93] - 2026-12-05

- fix(security): pin enrichment manifest digest to break snapshot+manifest TOFU pair (#277) ([#285](https://github.com/svg153/copilot-model-router/pull/285))

## [1.0.92] - 2026-12-05

- feat(server): request/idle timeout on loopback server (anti slow-client) ([#284](https://github.com/svg153/copilot-model-router/pull/284))

## [1.0.91] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.90...v1.0.91).

## [1.0.90] - 2026-12-05

- ci: daily full release integrity scheduled job (no --scope-to) ([#279](https://github.com/svg153/copilot-model-router/pull/279))
- fix(release): hard error when --scope-to/--changelog passed with no value (#275) ([#282](https://github.com/svg153/copilot-model-router/pull/282))
- fix(release): broaden orphan/wrong-tree scan to all v* tags ([#283](https://github.com/svg153/copilot-model-router/pull/283))

## [1.0.89] - 2026-12-05

- feat(release): emit out-of-scope findings as GitHub ::warning:: annotations (#272) ([#281](https://github.com/svg153/copilot-model-router/pull/281))

## [1.0.88] - 2026-12-05

- test(e2e-lifecycle): fix shadowed after hook and add leak assertions on 412 ([#280](https://github.com/svg153/copilot-model-router/pull/280))

## [1.0.87] - 2026-12-05

- feat(release): scope post-push integrity gate to the bumped version (#263) ([#270](https://github.com/svg153/copilot-model-router/pull/270))

## [1.0.86] - 2026-12-05

- feat(tests): controlled goldens regeneration script (issue #261) ([#269](https://github.com/svg153/copilot-model-router/pull/269))

## [1.0.85] - 2026-12-05

- test(e2e): ampliar cobertura guardar/aplicar/undo/pins/412/catálogo (#264) ([#268](https://github.com/svg153/copilot-model-router/pull/268))

## [1.0.84] - 2026-12-05

- fix: quick wins r12 — debug log, postpush perms, fetch-tags comment (#257 #258 #259) ([#265](https://github.com/svg153/copilot-model-router/pull/265))

## [1.0.83] - 2026-12-05

- fix(scripts): filtro semver estricto de tags en check-release-integrity (issue #262) ([#267](https://github.com/svg153/copilot-model-router/pull/267))

## [1.0.82] - 2026-12-05

- docs: documentar cota de backoff y timer ref'd del enrichment (issue #260) ([#266](https://github.com/svg153/copilot-model-router/pull/266))

## [1.0.81] - 2026-12-05

- refactor(i18n): name-based SECTION_MAP so README reorders keep parity ([#256](https://github.com/svg153/copilot-model-router/pull/256))

## [1.0.80] - 2026-12-05

- feat(release-integrity): detect orphan tags and wrong-tree tags ([#254](https://github.com/svg153/copilot-model-router/pull/254))
- ci(release): add post-push integrity check job ([#255](https://github.com/svg153/copilot-model-router/pull/255))

## [1.0.79] - 2026-12-05

- docs(enrichment): document ref'd timer behavior and consumer impact ([#253](https://github.com/svg153/copilot-model-router/pull/253))

## [1.0.78] - 2026-12-05

- docs: update README with v1.0.72-v1.0.77 features ([#251](https://github.com/svg153/copilot-model-router/pull/251))
- docs: document undo-scan backoff latency bound (6125 ms) ([#252](https://github.com/svg153/copilot-model-router/pull/252))

## [1.0.77] - 2026-12-05

- perf(enrichment): fetch del snapshot y del manifest en paralelo con presupuesto comun ([#241](https://github.com/svg153/copilot-model-router/pull/241))
- fix(renderer): sync SSE stale banner with real DOM state (#236) ([#243](https://github.com/svg153/copilot-model-router/pull/243))

## [1.0.76] - 2026-12-05

- ci(release): exencion del gate de rollback indexada por SHA de bump (#232) ([#242](https://github.com/svg153/copilot-model-router/pull/242))

## [1.0.75] - 2026-12-05

- test: limpiar COPILOT_ROUTER_TMP_GC_MS en bloques try/finally (#235) ([#240](https://github.com/svg153/copilot-model-router/pull/240))

## [1.0.74] - 2026-12-05

- docs: English README and ES/EN parity check (#231) ([#239](https://github.com/svg153/copilot-model-router/pull/239))

## [1.0.73] - 2026-12-05

- ci: script to apply and verify main branch protection ([#238](https://github.com/svg153/copilot-model-router/pull/238))

## [1.0.72] - 2026-12-05

- chore(ci): CODEOWNERS para workflows y gate de integridad + docs de proteccion ([#226](https://github.com/svg153/copilot-model-router/pull/226))
- fix: bound the undo-depth cache re-scan loop with a cap + backoff (#233) ([#237](https://github.com/svg153/copilot-model-router/pull/237))

## [1.0.71] - 2026-12-05

- refactor(core): remove dead code and eslint-disable from defaultRoutingFor (#217) ([#225](https://github.com/svg153/copilot-model-router/pull/225))
- security(enrichment): verificar SHA del manifest de snapshot en runtime (#218) ([#227](https://github.com/svg153/copilot-model-router/pull/227))
- fix(undo): re-check mutation epoch before committing undo-depth cache (#215) ([#228](https://github.com/svg153/copilot-model-router/pull/228))

## [1.0.70] - 2026-12-05

- docs: threat model of the loopback server token (ES/EN) ([#229](https://github.com/svg153/copilot-model-router/pull/229))
- ci: align Node versions across workflows to 22 (#213) ([#220](https://github.com/svg153/copilot-model-router/pull/220))
- fix(persistence): reclaim future-ts tmp orphans (#212) ([#221](https://github.com/svg153/copilot-model-router/pull/221))
- fix(ci): release rollback also reverts the bump commit (#211) ([#223](https://github.com/svg153/copilot-model-router/pull/223))
- fix(renderer): give up SSE reconnects after repeated stale-token rejections (#214) ([#224](https://github.com/svg153/copilot-model-router/pull/224))

## [1.0.69] - 2026-12-05

- test: revive the vacuous routing.json source guard after split #209 (#210) ([#222](https://github.com/svg153/copilot-model-router/pull/222))

## [1.0.68] - 2026-12-05

- refactor(persistence): split routing-persistence into submodules behind a stable facade ([#209](https://github.com/svg153/copilot-model-router/pull/209))

## [1.0.67] - 2026-12-05

- fix(persistence): floor COPILOT_ROUTER_TMP_GC_MS to protect in-flight tmp ([#208](https://github.com/svg153/copilot-model-router/pull/208))

## [1.0.66] - 2026-12-05

- perf(persistence): cachear profundidad del undo stack de routers (#196) ([#207](https://github.com/svg153/copilot-model-router/pull/207))

## [1.0.65] - 2026-12-05

- hardening(server): exigir token en GET /events contra agotamiento de slots SSE (#197) ([#206](https://github.com/svg153/copilot-model-router/pull/206))

## [1.0.64] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.63...v1.0.64).

## [1.0.63] - 2026-12-05

- fix(persistence): GC cubre tmp de routing.json y removed solo cuenta unlinks exitosos (#192) ([#201](https://github.com/svg153/copilot-model-router/pull/201))
- fix(renderer): cancelar timer de reconexion SSE en pagehide/unload (#194) ([#203](https://github.com/svg153/copilot-model-router/pull/203))
- chore(release): documentar drift v1.0.33 y gate CI de integridad tag/CHANGELOG (#195) ([#202](https://github.com/svg153/copilot-model-router/pull/202))
- hardening(persistence): gatear injectFsFailure tras COPILOT_ROUTER_FS_INJECTION=1 (#198) ([#204](https://github.com/svg153/copilot-model-router/pull/204))
- chore(ci): eslint de correccion + job en test.yml (#199) ([#205](https://github.com/svg153/copilot-model-router/pull/205))

## [1.0.62] - 2026-12-05

- fix(persistence): GC de ficheros *.tmp huerfanos en ROUTERS_DIR (#179) ([#190](https://github.com/svg153/copilot-model-router/pull/190))

## [1.0.61] - 2026-12-05

- test/persistence: journal crash recovery + newer-truth guard in finaliseRenameJournal ([#191](https://github.com/svg153/copilot-model-router/pull/191))

## [1.0.60] - 2026-12-05

- docs(persistence): document the in-process scope of the 412 optimistic lock (#182) ([#189](https://github.com/svg153/copilot-model-router/pull/189))

## [1.0.59] - 2026-12-05

- fix(server): SSE over-limit uses clean 503 + client exponential backoff ([#186](https://github.com/svg153/copilot-model-router/pull/186))

## [1.0.58] - 2026-12-05

- hardening(persistence): reconcile routers at server startup ([#184](https://github.com/svg153/copilot-model-router/pull/184))

## [1.0.57] - 2026-12-05

- feat(server+renderer): sync routers undo chip across tabs via SSE broadcast ([#187](https://github.com/svg153/copilot-model-router/pull/187))

## [1.0.56] - 2026-12-05

- i18n+docs: translate routersUndoInfo initial text and clarify first-creation undo gap ([#188](https://github.com/svg153/copilot-model-router/pull/188))

## [1.0.55] - 2026-12-05

- fix(renderer): define isPicked in client-core instead of a test stub ([#185](https://github.com/svg153/copilot-model-router/pull/185))

## [1.0.54] - 2026-12-05

- hardening(persistence): serializar mutaciones + rename transaccional (#167) ([#175](https://github.com/svg153/copilot-model-router/pull/175))

## [1.0.53] - 2026-12-05

- feat(undo): pila multi-paso de deshaceres para routers (#166) ([#174](https://github.com/svg153/copilot-model-router/pull/174))

## [1.0.52] - 2026-12-05

- docs: maintain CHANGELOG.md automatically on release ([#171](https://github.com/svg153/copilot-model-router/pull/171))
- test: 6 core/config e2e flows for the renderer client (15 total) ([#173](https://github.com/svg153/copilot-model-router/pull/173))

## [1.0.51] - 2026-12-05

- test: adversarial fuzz for router name validation + reserved-name guard ([#172](https://github.com/svg153/copilot-model-router/pull/172))

## [1.0.50] - 2026-12-05

- feat: optional fsync in writeAtomic before rename (COPILOT_ROUTER_FSYNC) ([#170](https://github.com/svg153/copilot-model-router/pull/170))

## [1.0.49] - 2026-12-05

- feat: SSE connection limit, heartbeat and cleanup hardening ([#169](https://github.com/svg153/copilot-model-router/pull/169))

## [1.0.48] - 2026-12-05

- deps: bump actions/setup-node from 4 to 7 ([#153](https://github.com/svg153/copilot-model-router/pull/153))
- deps: bump peter-evans/create-pull-request from 8.1.1 to 8.1.3 ([#154](https://github.com/svg153/copilot-model-router/pull/154))
- deps: bump actions/checkout from 4 to 7 ([#155](https://github.com/svg153/copilot-model-router/pull/155))
- ci: run e2e and e2e:renderer on Windows matrix ([#168](https://github.com/svg153/copilot-model-router/pull/168))
- chore: refresh model data snapshot ([#152](https://github.com/svg153/copilot-model-router/pull/152))

## [1.0.47] - 2026-12-05

- test: e2e renderer flows — CLIENT_ROUTERS vs real loopback server ([#159](https://github.com/svg153/copilot-model-router/pull/159))

## [1.0.46] - 2026-12-05

- feat(routers): rename carries originalName so undo restores it and removes the new file ([#158](https://github.com/svg153/copilot-model-router/pull/158))

## [1.0.45] - 2026-12-05

- fix: truncate machine-local error logs to name+message (issue #144) ([#156](https://github.com/svg153/copilot-model-router/pull/156))
- ci: add windows-latest matrix to test workflow (issue #145) ([#157](https://github.com/svg153/copilot-model-router/pull/157))

## [1.0.44] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.43...v1.0.44).

## [1.0.43] - 2026-12-05

- test: real end-to-end suite for server + renderer (#128) ([#139](https://github.com/svg153/copilot-model-router/pull/139))
- security: fijar create-pull-request a SHA + Dependabot github-actions ([#148](https://github.com/svg153/copilot-model-router/pull/148))
- fix: undoRouting raises 400 on no-op like undoRouters (#141) ([#149](https://github.com/svg153/copilot-model-router/pull/149))
- ux/docs: i18n degradedWarning, unify setStatus/setSavedStatus, README 500 (#142) ([#150](https://github.com/svg153/copilot-model-router/pull/150))
- test: resilient e2e teardown and environment-independent guards (#143) ([#151](https://github.com/svg153/copilot-model-router/pull/151))

## [1.0.42] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.41...v1.0.42).

## [1.0.41] - 2026-12-05

- fix(renderer): use the router returned by /routers/save when the list refresh fails (#121) ([#137](https://github.com/svg153/copilot-model-router/pull/137))
- fix(router): harden SSE broadcast and make disk writes atomic (#127) ([#138](https://github.com/svg153/copilot-model-router/pull/138))

## [1.0.40] - 2026-12-05

- test: guard catalogFilter uniqueness and wiring order (#125) ([#135](https://github.com/svg153/copilot-model-router/pull/135))
- docs(readme): fix stale test command, routers.json ref and document #116 error contract ([#136](https://github.com/svg153/copilot-model-router/pull/136))

## [1.0.39] - 2026-12-05

- test(persistence): vela el contrato ClientError de los errores de validación (#124) ([#134](https://github.com/svg153/copilot-model-router/pull/134))

## [1.0.38] - 2026-12-05

- fix(persistence): el undo sin cambios avisa en vez de devolver éxito vacío (#118) ([#131](https://github.com/svg153/copilot-model-router/pull/131))
- fix(server): degrade post-persist failures to 200 instead of 500 (#120) ([#132](https://github.com/svg153/copilot-model-router/pull/132))
- test: guard the documented no-CORS invariant of the loopback server ([#133](https://github.com/svg153/copilot-model-router/pull/133))

## [1.0.37] - 2026-12-05

- fix(renderer): no dejar la pestaña sucia al aplicar un router (#119) ([#130](https://github.com/svg153/copilot-model-router/pull/130))

## [1.0.36] - 2026-12-05

- test: guard that every client module is embedded in the renderer join ([#129](https://github.com/svg153/copilot-model-router/pull/129))

## [1.0.35] - 2026-12-05

- ux: aclarar que /routers/undo restaura el snapshot completo ([#117](https://github.com/svg153/copilot-model-router/pull/117))

## [1.0.34] - 2026-12-05

- test(renderer): pin every client module to its own golden (#103) ([#115](https://github.com/svg153/copilot-model-router/pull/115))
- fix(server): sanear los errores HTTP de las APIs del canvas (#108) ([#116](https://github.com/svg153/copilot-model-router/pull/116))

## [1.0.33] - 2026-12-05

**Anomalía de release (drift): versión bumps que nunca llegó a publicarse.** El
commit de bump `1bca440 chore(release): v1.0.33` llegó a `main` y subió
`package.json` a `1.0.33`, pero `release.yml` interrumpió su ejecución justo
después de ese push: nunca se creó el tag `v1.0.33` ni su GitHub release. El
único cambio que debía componer v1.0.33 —el PR #115, `test(renderer): pin every
client module to its own golden (#103)`— quedó absorbido por las notas generadas
de v1.0.34, porque `gh release create --generate-notes` compara contra el último
tag existente (`v1.0.32`) y por tanto lista #115 bajo v1.0.34.

Se documenta el hueco aquí en lugar de mover #115 fuera de `[1.0.34]`: moverlo
sería **menos honesto**, porque este archivo refleja las notas realmente
publicadas, y la release v1.0.34 sí incluyó #115. Duplicar el bullet en una
sección `[1.0.33]` inventaría cambios de una release que nunca existió. Esta
sección existe solo para dejar constancia del drift y como baseline explícito del
gate de integridad `scripts/check-release-integrity.mjs`, que exime `1.0.33` de
exigir tag y notas propias para que CI pase. Ver issue #195.

## [1.0.32] - 2026-12-05

- fix(security): reject prototype keys in mergeRouting patch merges ([#114](https://github.com/svg153/copilot-model-router/pull/114))

## [1.0.31] - 2026-12-05

- fix(renderer): keep routers revision out of routing apply responses (#102) ([#113](https://github.com/svg153/copilot-model-router/pull/113))

## [1.0.30] - 2026-12-05

- test(renderer): probar catalogFilter desde la fuente compartida embebida ([#112](https://github.com/svg153/copilot-model-router/pull/112))

## [1.0.29] - 2026-12-05

- hardening: Cache-Control: no-store en los GET/SSE del servidor loopback (#107) ([#111](https://github.com/svg153/copilot-model-router/pull/111))

## [1.0.28] - 2026-12-05

- fix(ci): corregir indentación YAML inválida en test.yml ([#101](https://github.com/svg153/copilot-model-router/pull/101))
- test: cubrir 403 (token ausente/incorrecto) en los endpoints /routers/* ([#110](https://github.com/svg153/copilot-model-router/pull/110))

## [1.0.27] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.26...v1.0.27).

## [1.0.26] - 2026-12-05

- feat: Routers estilo VS Code — definiciones when, pestaña Routers y decisor explícito ([#98](https://github.com/svg153/copilot-model-router/pull/98))
- ux: unificar terminología provider vs fabricante en la UI ([#99](https://github.com/svg153/copilot-model-router/pull/99))
- refactor(routing): dividir el monolito en core/persistence/diagnostics ([#100](https://github.com/svg153/copilot-model-router/pull/100))

## [1.0.25] - 2026-12-05

- feat(routing): validar y persistir el pin de esfuerzo por modelo (Closes #80) ([#97](https://github.com/svg153/copilot-model-router/pull/97))

## [1.0.24] - 2026-12-05

- fix(check-readme): normalize CRLF line endings for portable drift check ([#96](https://github.com/svg153/copilot-model-router/pull/96))

## [1.0.23] - 2026-12-05

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.22...v1.0.23).

## [1.0.22] - 2026-12-05

- test: ampliar goldens del renderer a 1 por modulo (issue #86) ([#94](https://github.com/svg153/copilot-model-router/pull/94))
- fix: fallbackProviderLabel devuelve fallback reconocible para etiqueta vacia (Closes #83) ([#95](https://github.com/svg153/copilot-model-router/pull/95))

## [1.0.21] - 2026-12-04

- feat: add text search to model catalog ([#92](https://github.com/svg153/copilot-model-router/pull/92))

## [1.0.20] - 2026-12-04

- docs: cifras del README derivadas de meta.counts ([#91](https://github.com/svg153/copilot-model-router/pull/91))

## [1.0.19] - 2026-12-04

- fix(vendor-hints): evitar colisiones de prefijos cortos (#85) ([#90](https://github.com/svg153/copilot-model-router/pull/90))

## [1.0.18] - 2026-12-04

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.17...v1.0.18).

## [1.0.17] - 2026-12-04

- ci: smoke node --check sobre todos los .mjs ([#87](https://github.com/svg153/copilot-model-router/pull/87))
- refactor: módulo compartido de normalización de ids ([#88](https://github.com/svg153/copilot-model-router/pull/88))
- test: cover workflow.mjs ([#89](https://github.com/svg153/copilot-model-router/pull/89))

## [1.0.16] - 2026-12-04

- chore: refresh model data snapshot ([#73](https://github.com/svg153/copilot-model-router/pull/73))

## [1.0.15] - 2026-12-04

- test(vendor): exhaustive hint→vendor regression table (Closes #64) ([#72](https://github.com/svg153/copilot-model-router/pull/72))

## [1.0.14] - 2026-12-04

- fix(snapshot): add CURATED_OVERRIDES for runtime-only models (Closes #62) ([#75](https://github.com/svg153/copilot-model-router/pull/75))

## [1.0.13] - 2026-12-04

- fix(vendor-hints): hydrafusion resolves to Microsoft, not GitHub Copilot (Closes #61) ([#74](https://github.com/svg153/copilot-model-router/pull/74))

## [1.0.12] - 2026-12-04

- No pull requests recorded in the release notes. See the [full diff](https://github.com/svg153/copilot-model-router/compare/v1.0.11...v1.0.12).

## [1.0.11] - 2026-12-04

- docs(readme): document model data origin pipeline (snapshot vs heuristic) ([#67](https://github.com/svg153/copilot-model-router/pull/67))
- feat(byok): readable provider labels with rename affordance ([#69](https://github.com/svg153/copilot-model-router/pull/69))
- refactor(vendor-hints): unify vendor inference into a single shared module ([#66](https://github.com/svg153/copilot-model-router/pull/66))

## [1.0.10] - 2026-12-04

- chore: refresh model data snapshot ([#58](https://github.com/svg153/copilot-model-router/pull/58))

## [1.0.9] - 2026-12-04

- harden: recuperación de errores humanos + fixes teclado/a11y (impeccable P2) ([#59](https://github.com/svg153/copilot-model-router/pull/59))

## [1.0.8] - 2026-11-12

- feat(router): buscador de modelos + panel bilingüe ES/EN (P1-2/P1-3) ([#57](https://github.com/svg153/copilot-model-router/pull/57))

## [1.0.7] - 2026-11-12

- chore: refresh model data snapshot ([#54](https://github.com/svg153/copilot-model-router/pull/54))

## [1.0.6] - 2026-11-12

- docs: PRODUCT.md (impeccable init) ([#55](https://github.com/svg153/copilot-model-router/pull/55))
- Craft P1-1: guardado protegido con revisión de cambios, conflicto 412 y deshacer ([#56](https://github.com/svg153/copilot-model-router/pull/56))

## [1.0.5] - 2026-11-12

- feat(bench): fijar esfuerzo en Comparativas + snapshot 2026-11 con estimación cross-generación ([#53](https://github.com/svg153/copilot-model-router/pull/53))

## [1.0.4] - 2026-11-12

- feat(routing): modal de fallback accesible y legible (audit P1/P2) ([#52](https://github.com/svg153/copilot-model-router/pull/52))

## [1.0.3] - 2026-11-12

- chore: refresh model data snapshot ([#47](https://github.com/svg153/copilot-model-router/pull/47))

## [1.0.2] - 2026-11-12

- feat(canvas): botón + y modal de catálogo para añadir modelos de fallback ([#51](https://github.com/svg153/copilot-model-router/pull/51))

## [1.0.1] - 2026-11-12

- Add Orchestrate stage and model catalog diagnostics ([#1](https://github.com/svg153/copilot-model-router/pull/1))
- feat(model-router): provider label editor and configurable fallback chains ([#2](https://github.com/svg153/copilot-model-router/pull/2))
- ci: run node --test on push and PR (Node 20/22) ([#16](https://github.com/svg153/copilot-model-router/pull/16))
- fix(install): install.ps1 works on fresh clone and copies data/vendor/test ([#15](https://github.com/svg153/copilot-model-router/pull/15))
- chore: .gitignore .software-factory/, MIT LICENSE, package.json with npm test ([#17](https://github.com/svg153/copilot-model-router/pull/17))
- feat: cadenas de fallback visibles en la política (prosa de permiso) ([#18](https://github.com/svg153/copilot-model-router/pull/18))
- test: servidor HTTP de extension.mjs cubierto (nuevo server.mjs extraído) ([#19](https://github.com/svg153/copilot-model-router/pull/19))
- fix(routing): normalizar ids de modelo al guardar/cargar + diagnósticos de pins ([#20](https://github.com/svg153/copilot-model-router/pull/20))
- feat(security): POST /routing exige token por instancia + guarda de Host ([#21](https://github.com/svg153/copilot-model-router/pull/21))
- feat(data): manifiesto SHA-256 de artefactos generados y vendorizados ([#22](https://github.com/svg153/copilot-model-router/pull/22))
- docs(skills): routing investigation skills (forensics + persistence debug) ([#25](https://github.com/svg153/copilot-model-router/pull/25))
- refactor: split renderer.mjs into per-tab modules ([#24](https://github.com/svg153/copilot-model-router/pull/24))
- docs: templates de issue y PR en .github/ ([#26](https://github.com/svg153/copilot-model-router/pull/26))
- fix(install): copy renderer/ and skip build-data tests in installed tree ([#28](https://github.com/svg153/copilot-model-router/pull/28))
- ci: verify data/vendor manifest SHA-256 on every run ([#37](https://github.com/svg153/copilot-model-router/pull/37))
- security: compare routerToken with crypto.timingSafeEqual ([#38](https://github.com/svg153/copilot-model-router/pull/38))
- security: Content-Security-Policy frame-ancestors 'none' on canvas HTML ([#39](https://github.com/svg153/copilot-model-router/pull/39))
- chore: add scripts/regen-golden.mjs for renderer golden regeneration ([#40](https://github.com/svg153/copilot-model-router/pull/40))
- test: per-module renderer tests + export escapeJsonForScript ([#41](https://github.com/svg153/copilot-model-router/pull/41))
- chore: pin SOURCE_URLS upstream sources to commit SHAs ([#42](https://github.com/svg153/copilot-model-router/pull/42))
- ci: refresh-data opens a PR instead of pushing to main ([#43](https://github.com/svg153/copilot-model-router/pull/43))
- chore: refresh model data snapshot ([#45](https://github.com/svg153/copilot-model-router/pull/45))
- fix(renderer): fallback rows crash on null select (roles + subagents) ([#48](https://github.com/svg153/copilot-model-router/pull/48))
- fix(canvas): etiqueta de coste en el selector y esfuerzo filtrado por modelo ([#49](https://github.com/svg153/copilot-model-router/pull/49))
- feat(canvas): buscador de modelos y chips reordenables para la cadena de fallback ([#50](https://github.com/svg153/copilot-model-router/pull/50))
- feat: automated extension release on model-router changes ([#46](https://github.com/svg153/copilot-model-router/pull/46))


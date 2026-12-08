# Architecture / Arquitectura

> Bilingual reference (ES/EN) — index of the Model Router architecture documents.
> Every claim cites the real source under `model-router/`. If the code changes,
> update the relevant sub-file.
>
> Referencia bilingüe (ES/EN) — índice de los documentos de arquitectura del
> Model Router. Cada afirmación cita el código real bajo `model-router/`. Si el
> código cambia, actualiza el sub-archivo correspondiente.

---

## Overview / Visión general

The panel talks to an ephemeral HTTP server bound to `127.0.0.1` only. Until
round 14 the request handler lived in a single `server.mjs` (~781 lines). It is
now split into focused modules so each piece can be reasoned about and tested on
its own, and so the live-session dependencies (catalog fetch, benchmark fetch,
subagent-settings push) stay injected through one entry point instead of being
woven through the handler.

El panel habla con un servidor HTTP efímero ligado solo a `127.0.0.1`. Hasta la
ronda 14 el manejador de peticiones vivía en un único `server.mjs` (~781 líneas).
Ahora está dividido en módulos enfocados, de modo que cada pieza se pueda razonar
y probar por separado y que las dependencias de la sesión viva (obtención de
catálogo, de benchmarks y empuje de ajustes de subagente) sigan inyectadas a
través de un único punto de entrada en lugar de estar tejidas en el manejador.

```mermaid
graph TD
    EXT["extension.mjs<br/>arranca startServer(deps)"] --> SRV["server.mjs<br/>entrada: token, límites, listen"]
    SRV --> RT["server/routes.mjs<br/>despachador GET/POST"]
    SRV --> SSE["server/sse.mjs<br/>difusión + /events"]
    SRV --> PERS["server/persistence.mjs<br/>degradación post-persistencia"]
    SRV --> HTTP["server/http.mjs<br/>primitivas HTTP + saneo"]
    RT --> SSE
    RT --> HTTP
    RT --> RC["routing.mjs / renderer/index.mjs"]
    PERS --> SSE
    PERS --> RC
    SSE --> HTTP
    HTTP --> RC
```

The arrows mean "imports / depends on". The layering is strictly acyclic:
`http.mjs` depends on no other `server/*` module, `sse.mjs` and `persistence.mjs`
sit above it, `routes.mjs` composes them, and `server.mjs` wires everything and
listens. This ordering (http → sse/persistence → routes → server) guarantees no
import cycle.

Las flechas significan «importa / depende de». El estrato es estrictamente
acíclico: `http.mjs` no depende de ningún otro módulo de `server/*`, `sse.mjs` y
`persistence.mjs` se apoyan sobre él, `routes.mjs` los compone y `server.mjs` lo
conecta todo y se pone a escuchar. Este orden (http → sse/persistence → routes →
server) garantiza que no exista ciclo de importación.

---

## Documents / Documentos

| Document | Content |
| --- | --- |
| [routing.md](architecture/routing.md) | Routing domain modules (`routing-core.mjs`, `routing/`) |
| [server.md](architecture/server.md) | Server entry point, HTTP layer, SSE, persistence, routes, server contract |
| [renderer.md](architecture/renderer.md) | Renderer module map and client-side chunks |
| [data-pipeline.md](architecture/data-pipeline.md) | Enrichment, persistence, data flow, troubleshooting |

---

## Commands / Comandos

From the repository root (`package.json` scripts):

| Command | What it runs |
| --- | --- |
| `npm test` | `node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"` — unit + integration suite with `NODE_ENV=test` injected |
| `npm run smoke` | `node scripts/smoke.mjs` — `node --check` over every `.mjs` |
| `npm run e2e` | `node scripts/e2e.mjs` — boots the real loopback server, full HTTP walk |
| `npm run e2e:renderer` | `node scripts/test-renderer-flows.mjs` — runs every `model-router/test/renderer-flows/*.test.mjs` with explicit paths (portable across OS/Node: #393) |
| `npm run lint` | `eslint . --max-warnings 0` |
| `npm run check:readme` | `node scripts/check-readme.mjs` — README figures vs `meta.counts` |
| `npm run check:readme:i18n` | `node scripts/check-readme-i18n.mjs` — ES/EN README parity |

Desde la raíz del repositorio (scripts de `package.json`): la tabla anterior es
idéntica en ambos idiomas: `npm test`, `npm run smoke`, `npm run e2e`,
`npm run e2e:renderer`, `npm run lint`, `npm run check:readme` y
`npm run check:readme:i18n`.

---

## Release triggers / Disparadores de release

EN: a release is published only when a push to `main` touches `model-router/**`
or `scripts/**` (issue #427 — the operational scripts are part of the product
surface), or when started manually via `workflow_dispatch`. Docs, workflows,
READMEs, `CHANGELOG.md` and `.software-factory/**` never trigger a release, and
the bot's own bump/CHANGELOG commits cannot recurse (they touch neither trigger
path and carry `[skip ci]`). Full policy: [`testing-ci.md`](testing-ci.md)
section 7.

ES: solo se publica un release cuando un push a `main` toca `model-router/**` o
`scripts/**` (issue #427 — los scripts operativos forman parte de la superficie
del producto), o cuando se arranca manualmente vía `workflow_dispatch`. Los
docs, los workflows, los README, `CHANGELOG.md` y `.software-factory/**` nunca
disparan un release, y los commits propios del bot (bump/CHANGELOG) no pueden
recursar (no tocan ningún path de disparo y llevan `[skip ci]`). Política
completa: [`testing-ci.md`](testing-ci.md) sección 7.

---

See also / Consulta también: [`token-threat-model.md`](token-threat-model.md)
(token threat model / modelo de amenaza del token) and
[`branch-protection.md`](branch-protection.md) (CI/release gates / gates de CI y
release).

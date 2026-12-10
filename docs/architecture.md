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
    SRV --> RT["server/routes.mjs<br/>agregador GET/POST"]
    SRV --> SSE["server/sse.mjs<br/>difusión + /events"]
    SRV --> PERS["server/persistence.mjs<br/>degradación post-persistencia"]
    SRV --> HTTP["server/http.mjs<br/>primitivas HTTP + saneo"]
    RT --> SSE
    RT --> HTTP
    RT --> RDOM["server/routes/<br/>módulos de dominio de rutas (#842)"]
    RDOM --> HTTP
    RDOM --> SSE
    RDOM --> RC["routing.mjs / renderer/index.mjs"]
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

Since #842 (PR #851), `routes.mjs` is a thin aggregator: the endpoint handlers
live in the domain modules under `server/routes/` (`guards`, `events`,
`routing`, `catalog`, `routers`, `routers-read`, `meta`, `reply`), composed
without behavior changes. Details: [`server-internals.md`](server-internals.md).

Las flechas significan «importa / depende de». El estrato es estrictamente
acíclico: `http.mjs` no depende de ningún otro módulo de `server/*`, `sse.mjs` y
`persistence.mjs` se apoyan sobre él, `routes.mjs` los compone y `server.mjs` lo
conecta todo y se pone a escuchar. Este orden (http → sse/persistence → routes →
server) garantiza que no exista ciclo de importación.

Desde #842 (PR #851), `routes.mjs` es un agregado delgado: los manejadores de
endpoints viven en los módulos de dominio bajo `server/routes/` (`guards`,
`events`, `routing`, `catalog`, `routers`, `routers-read`, `meta`, `reply`),
compuestos sin cambios de comportamiento. Detalles:
[`server-internals.md`](server-internals.md).

---

## Full pipeline / Pipeline completo

End-to-end view (issue #841): panel renderer over HTTP, request routing,
persistence (history, undo, locks), providers, the enrichment + single-flight
path, and the SSE push path. Every node maps to a real module under
`model-router/`.

Vista de extremo a extremo (issue #841): panel renderer sobre HTTP,
enrutamiento de peticiones, persistencia (historial, undo, locks), proveedores,
la ruta de enriquecimiento + single-flight y la ruta de empuje SSE. Cada nodo
corresponde a un módulo real bajo `model-router/`.

```mermaid
graph TD
    subgraph PANEL["Renderer (renderer/index.mjs)"]
        UI["Panel UI + client-sse.mjs"]
    end
    subgraph SERVER["HTTP server, 127.0.0.1 only"]
        SRV["server.mjs<br/>token, rate limits, listen"]
        RT["server/routes.mjs<br/>GET/POST aggregator"]
        HTTP["server/http.mjs<br/>primitives + sanitization"]
        SSE["server/sse.mjs<br/>broadcast + /events"]
        SPERS["server/persistence.mjs<br/>post-persist degradation"]
        RDOM["server/routes/<br/>domain route modules (#842)"]
    end
    subgraph PERSIST["Persistence (persistence/)"]
        HIST["history.mjs"]
        UNDO["undo-stack.mjs"]
        LOCKS["routers-lock.mjs / routing-lock.mjs"]
        ATOMIC["atomic-write.mjs"]
    end
    RP["routing.mjs / routing-persistence.mjs<br/>routing config resolution"]
    EXT["extension.mjs<br/>startServer(deps)"]
    SF["single-flight.mjs<br/>coalescer"]
    ENR["enrichment.mjs<br/>parsers + scoring"]
    PROV["Providers<br/>catalog + benchmarks"]

    UI -->|HTTP JSON| SRV
    UI -.->|SSE /events| SSE
    SRV --> RT
    RT --> HTTP
    RT --> SSE
    RT --> SPERS
    RT -->|history endpoints| HIST
    RT --> RDOM
    RDOM --> HTTP
    RDOM --> SSE
    SPERS --> RP
    RP --> HIST
    RP --> UNDO
    RP --> LOCKS
    RP --> ATOMIC
    EXT --> SRV
    EXT -->|catalog + benchmark fetch| SF
    ENR --> SF
    SF -->|one in-flight request| PROV
    ENR -->|atomic cache write| ATOMIC
    SSE -.->|routing changes broadcast| UI
```

Solid arrows are imports/request flow; dotted arrows are the SSE push channel
(`server/sse.mjs` ↔ `renderer/client-sse.mjs`). The single-flight coalescer
(`single-flight.mjs`, extracted to core in #836) deduplicates concurrent
catalog/benchmark fetches: `extension.mjs` wraps its provider calls and
`enrichment.mjs` wraps its refreshes, so bursts collapse into one upstream
request. Persistence mutations serialise through the routers/routing locks and
are journalled via `history.mjs` and `undo-stack.mjs` with atomic writes.

Las flechas sólidas son imports/flujo de petición; las punteadas son el canal
de empuje SSE (`server/sse.mjs` ↔ `renderer/client-sse.mjs`). El coalescer
single-flight (`single-flight.mjs`, extraído a core en #836) deduplica
obtenciones concurrentes de catálogo/benchmarks: `extension.mjs` envuelve sus
llamadas al proveedor y `enrichment.mjs` envuelve sus refreshes, de modo que las
rachas colapsan en una única petición aguas arriba. Las mutaciones de
persistencia se serializan mediante los locks de routers/routing y se
registran en `history.mjs` y `undo-stack.mjs` con escrituras atómicas.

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
| `npm run docs:parity` | `node scripts/check-docs-parity.mjs` — ES/EN heading parity of the bilingual docs (issue #939) |

Desde la raíz del repositorio (scripts de `package.json`): la tabla anterior es
idéntica en ambos idiomas: `npm test`, `npm run smoke`, `npm run e2e`,
`npm run e2e:renderer`, `npm run lint`, `npm run check:readme`,
`npm run check:readme:i18n` y `npm run docs:parity`.

---

## Release triggers / Disparadores de release

EN: a release is published only when a push to `main` touches `model-router/**`
or `scripts/**` (issue #427 — the operational scripts are part of the product
surface), or when started manually via `workflow_dispatch`. Docs, workflows,
READMEs, `CHANGELOG.md` and `.software-factory/**` never trigger a release, and
the bot's own bump/CHANGELOG commits cannot recurse (they touch neither trigger
path and carry `[skip ci]`). Full policy: [`ci.md`](ci.md)
section 3.

ES: solo se publica un release cuando un push a `main` toca `model-router/**` o
`scripts/**` (issue #427 — los scripts operativos forman parte de la superficie
del producto), o cuando se arranca manualmente vía `workflow_dispatch`. Los
docs, los workflows, los README, `CHANGELOG.md` y `.software-factory/**` nunca
disparan un release, y los commits propios del bot (bump/CHANGELOG) no pueden
recursar (no tocan ningún path de disparo y llevan `[skip ci]`). Política
completa: [`ci.md`](ci.md) sección 3.

---

See also / Consulta también: [`token-threat-model.md`](token-threat-model.md)
(token threat model / modelo de amenaza del token) and
[`branch-protection.md`](branch-protection.md) (CI/release gates / gates de CI y
release).

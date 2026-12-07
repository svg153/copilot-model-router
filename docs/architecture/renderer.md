# Renderer / Renderizador

> Bilingual reference (ES/EN) — renderer module map and client-side chunks.
> Referencia bilingüe (ES/EN) — mapa de módulos del renderizador y chunks del lado cliente.

Part of [`docs/architecture.md`](../architecture.md).

---

## `model-router/renderer/` — module map / mapa de módulos (issues #470, #486)

```
renderer/
├── index.mjs               — entrada del renderer
├── styles.mjs              — ensamblador: STYLES = STYLES_BASE + STYLES_MODALS
├── styles-constants.mjs    — STYLES_BASE: root, layout, cabecera, tablas, chips
├── styles-modals.mjs       — STYLES_MODALS: modales picker, cards, metros, escena,
│                              scrollbars (issue #470; renombrado en #486 desde el
│                              antiguo nombre «…-2» sin semántica)
├── client-scene.mjs        — ensamblador de CLIENT_SCENE desde los chunks
├── client-scene-render.mjs — helpers scenePoints() + buildScene() (issue #466)
├── client-routers.mjs      — ensamblador de CLIENT_ROUTERS
├── client-routers-core.mjs — pill de estado, bookkeeping undo, render de lista
│                              (issue #470)
└── body.mjs · catalog-filter.mjs · client-{actions,bench,catalog,core,guide,
    modal,routing,sse}.mjs · core-{dom,filter-ui,filtering,format,scoring,
    state}.mjs — resto de chunks del canvas
```

EN: the renderer is the canvas panel. It reads state through GETs and applies
changes through POSTs echoing `X-Router-Token` (and `Authorization: Bearer` on
the SSE stream, #467). The assembler modules in `renderer/` concatenate chunks
back with `join("\n")` to produce byte-identical goldens guarded by
`scripts/update-goldens.mjs --check` in CI.

ES: el renderizador es el panel del canvas. Lee el estado con los GET y aplica
cambios con POST haciendo eco de `X-Router-Token` (y `Authorization: Bearer` en
el stream SSE, #467). Los módulos ensambladores de `renderer/` concatenan los
chunks de vuelta con `join("\n")` para producir goldens byte-idénticos custodiados
por `scripts/update-goldens.mjs --check` en CI.

---

## Post-split rules / Reglas post-split

Since the #486 rename the old non-semantic `…-2` file name no longer appears
anywhere in the repository — `git grep` for it returns zero hits.

Dos reglas mantienen honestas las divisiones: los goldens son byte-idénticos
(los módulos ensambladores de `renderer/` concatenan los chunks de vuelta con
`join("\n")`, y `scripts/update-goldens.mjs --check` los custodia en CI), y
desde el rename de #486 el antiguo nombre «…-2» sin semántica ya no aparece en
ninguna parte del repositorio: `git grep` sobre él da cero resultados.
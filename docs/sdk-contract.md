# SDK contract / Contrato del SDK de Copilot

The extension runs inside the Copilot runtime, which provides
`@github/copilot-sdk/extension`. That package is never vendored or installed in
this repo (zero runtime dependencies), so a runtime upgrade can change or remove
any API the extension calls without a compile error here. The contract tests in
[`../model-router/test/contract-sdk-api.test.mjs`](../model-router/test/contract-sdk-api.test.mjs)
pin the exact surface the extension consumes, so any drift fails `npm test`.

La extensión se ejecuta dentro del runtime de Copilot, que provee
`@github/copilot-sdk/extension`. Ese paquete nunca se vendoriza ni se instala en
este repo (cero dependencias de runtime), así que una actualización del runtime
puede cambiar o eliminar cualquier API que la extensión llama sin un error de
compilación aquí. Los tests de contrato en
[`../model-router/test/contract-sdk-api.test.mjs`](../model-router/test/contract-sdk-api.test.mjs)
fijan la superficie exacta que la extensión consume, por lo que cualquier drift
hace fallar `npm test`.

## What is pinned / Qué se fija

### 1. Module imports / Imports de módulo

Only two specifiers exist, both `@github/copilot-sdk/extension`:

- `extension.mjs` imports `{ joinSession, createCanvas }`.
- `workflow.mjs` imports `{ defineWorkflow }`.

A new subpath (for example `@github/copilot-sdk/server`) fails the test until it
is pinned deliberately.

### 2. Session RPC surface / Superficie RPC de la sesión

The only `session.rpc.*` methods the extension may call:

| Method | Argument shape | Where |
| --- | --- | --- |
| `session.rpc.tools.updateSubagentSettings` | `{ subagents }` | `applySubagentSettings` in `extension.mjs` |
| `session.rpc.model.list` | `{ skipCache }` | `fetchCatalog` in `extension.mjs` |

### 3. Session logging / Logs de sesión

`session.log(message, { level })` with the level vocabulary pinned to
`warning` and `error`. Adding a level is a contract change and must be added to
the pin in the test.

### 4. Extension registration / Registro de la extensión

`joinSession` receives `{ workflows, hooks, canvases }`:

- `workflows`: exactly `[planThenExecute, routerDecide]`.
- `hooks.onSessionStart`: returns `{ additionalContext }` (a prose string the
  agent receives at session start).
- `canvases`: one canvas with id `model-router` and exactly the seven actions
  `get_routing`, `get_catalog`, `get_benchmarks`, `refresh_data`, `set_routing`,
  `reset_routing`, `apply_subagent_settings`. `open` hands the renderer
  `{ title, status: "live", url }`; `onClose` tears the per-instance server down.

### 5. Workflow contract / Contrato de workflows

`defineWorkflow(definition)` returns the definition unchanged. Each definition
must keep:

- `meta.name`, `meta.description`, `meta.phases`, and a JSON-Schema `meta.argsSchema`
  with `required: ["task"]`.
- An async `run(ctx)` whose ctx is limited to the documented members:
  `args`, `runId`, `phase`, `log`, `agent`, `pipeline`.

The behavioral test runs both workflows against a Proxy-wrapped ctx that throws
on any member outside that set, and pins the `ctx.agent(prompt, options)`
options surface to `{ label, model, reasoningEffort }` plus the result shapes
(`{ ok, models, orchestration, ..., failover }` for plan-then-execute — the
`failover` key reports `servedBy`/`fallbackUsed` per delegation stage, issue
#852 — and `{ ok, reason }` / `{ ok, router, route, model, effort, reason,
servedBy, fallbackUsed }` for router-decide).

### 6. Prompt sanitization / Sanitización de prompts (issue #665)

Everything untrusted that `workflow.mjs` interpolates into a stage prompt — the
caller's `task`, the supplied `targets`, and the orchestration model's own
output — passes through `sanitizePromptValue` before it reaches a prompt. The
sanitizer drops C0 control characters, escapes the fence characters (`<`, `>`)
and `---` runs with a zero-width space so a payload cannot close an untrusted
block or fake a section boundary, and caps length per field (`SANITIZE_LIMITS`;
oversized values end with `...[truncated]`). Task and worker-output payloads are
additionally wrapped in `<<<Label ... Label>>>` untrusted-data blocks.

La salida del Orchestrate se valida con `parseOrchestration` (el patrón de
`parseRouteDecision`): se tolera prosa o cercas de código alrededor del JSON y
luego se comprueba el schema estrictamente — `summary` string no vacío, `targets`
array de strings con tope de cantidad (`MAX_ORCHESTRATION_TARGETS`) y de longitud
por elemento. Cualquier salida inválida aborta antes de la fase Plan, de modo que
una tarea maliciosa no puede inducir descomposiciones o unidades destructivas.
Targets son unidades de trabajo de texto libre (no ids de agentes), así que el
límite equivalente a una allowlist es la validación estructural más los techos de
cantidad y longitud.

Los tests de esta superficie viven en
[`../model-router/test/workflow.test.mjs`](../model-router/test/workflow.test.mjs)
(bloque "Issue #665"): inyección de delimitadores, tipos incorrectos,
desbordamiento de longitud y falsificación de boundaries en Verify.

## Update process / Proceso de actualización

When the Copilot runtime changes an SDK API:

1. **Find the breakage.** Run `npm test`. The contract test names the exact
   pinned shape that drifted (import line, RPC method, ctx member, action name,
   result key).
2. **Review the new API against the runtime docs.** Decide whether the extension
   should adopt the new API, keep the old one (if still supported), or adapt the
   call site.
3. **Change the call site and the pin in the same PR.** Update
   `model-router/test/contract-sdk-api.test.mjs` (and this document) together
   with `extension.mjs` / `workflow.mjs`, so the diff shows the old and new
   contract side by side. A PR that only edits the test to match new code
   without a documented reason defeats the guard.
4. **Verify.** `npm test` green, `npm run lint` green.

Cuando el runtime de Copilot cambia una API del SDK:

1. **Encuentra la rotura.** Ejecuta `npm test`. El test de contrato nombra la
   forma fijada exacta que driftó (línea de import, método RPC, miembro de ctx,
   nombre de acción, clave de resultado).
2. **Revisa la nueva API contra la documentación del runtime.** Decide si la
   extensión adopta la API nueva, mantiene la antigua (si sigue soportada) o
   adapta el call site.
3. **Cambia el call site y el pin en el mismo PR.** Actualiza
   `model-router/test/contract-sdk-api.test.mjs` (y este documento) junto con
   `extension.mjs` / `workflow.mjs`, para que el diff muestre el contrato viejo
   y el nuevo lado a lado. Un PR que solo edita el test para encajar con código
   nuevo sin razón documentada anula el guardián.
4. **Verifica.** `npm test` en verde, `npm run lint` en verde.

The static pins read the real sources, so they also guard against a refactor
that moves a call site to a new file without updating the contract: the
"no other SDK subpath" scan covers `model-router/*.mjs` and the
`routing/`, `server/`, `persistence/` directories.

Los pins estáticos leen los fuentes reales, así que también guardan contra un
refactor que mueva un call site a un archivo nuevo sin actualizar el contrato:
el scan de "ningún otro subpath del SDK" cubre `model-router/*.mjs` y los
directorios `routing/`, `server/`, `persistence/`.
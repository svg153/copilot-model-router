# Configuration reference / Referencia de configuración

> Bilingual reference (ES/EN) split out of the README by issue #337.
> The parts of `artifacts/routing.json` and of the Copilot CLI configuration that need more than a table row: permanent pins without the extension, the Auto profile, external providers and fallback chains.
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337.
> Las partes de `artifacts/routing.json` y de la configuración de Copilot CLI que dan más de sí que una fila de tabla: fijación permanente sin la extensión, perfil Auto, proveedores externos y cadenas de fallback.

---

## 1. Permanent pinning without the extension / Fijación permanente sin la extensión

The `copilot config` command **cannot** write these settings (it replies *"Edit
settings.json directly"*). The persisted form, verified against the CLI, is:

```json
"subagents": {
  "agents": {
    "explore": { "model": "<id>", "effortLevel": "low", "modelPolicy": "required" }
  },
  "maxConcurrency": 4
}
```

Inside a session, `/subagents` is the interactive route.

El comando `copilot config` **no** puede escribir estos ajustes (responde *"Edit
settings.json directly"*). La forma persistida, verificada contra el CLI, es:

```json
"subagents": {
  "agents": {
    "explore": { "model": "<id>", "effortLevel": "low", "modelPolicy": "required" }
  },
  "maxConcurrency": 4
}
```

Dentro de una sesión, `/subagents` es la vía interactiva.

## 2. Auto / Auto

`Auto` has no configurable threshold, but it does have a routing profile:

```powershell
copilot config autoTier efficiency
```

`efficiency` makes `Auto` prefer cheap models instead of escalating.

`Auto` no tiene umbral configurable, pero sí perfil de enrutado:

```powershell
copilot config autoTier efficiency
```

`efficiency` hace que `Auto` prefiera modelos baratos en lugar de escalar.

## 3. Another provider / Otro proveedor

External provider models are detected by the shape of their id (`<uuid>/model` or
`<hostname>/model`), so no id has to be configured. The only configurable thing is the
**visible name** of the group, in `providerLabels` inside `artifacts/routing.json`:

```json
"providerLabels": {
  "copilot": "GitHub Copilot",
  "<provider-id>": "Mi proveedor"
}
```

If you do not name it, the panel shows the truncated id: UUIDs render as `BYOK · a1b2c3d4`
and long names as `BYOK · hostname…`; an empty label renders as `BYOK · (sin etiqueta)`.
From the panel, in the **Catalog** tab, the "label" column shows the opaque id of these
groups and a pre-filled ✎ button to name them; you can also see the full id by clicking the
truncated text.

On a new machine you can seed it without editing the JSON:

```powershell
setx MODEL_ROUTER_PROVIDER_ID "<provider-id>"
setx MODEL_ROUTER_PROVIDER_LABEL "Nombre visible"
```

Los modelos del proveedor externo se detectan por la forma de su id (`<uuid>/model` o
`<hostname>/model`), así que no hay que configurar ningún id. Lo único configurable es el
**nombre visible** del grupo, en `providerLabels` dentro de `artifacts/routing.json`:

```json
"providerLabels": {
  "copilot": "GitHub Copilot",
  "<id-del-proveedor>": "Mi proveedor"
}
```

Si no le asignas nombre, el panel muestra el id truncado: los UUID se renderizan como
`BYOK · a1b2c3d4` y los nombres largos como `BYOK · hostname…`; una etiqueta vacía se
renderiza como `BYOK · (sin etiqueta)`. Desde el panel, en la
pestaña **Catalog**, la columna "label" muestra el id opaco de estos grupos y un botón
de ✎ pre-llenado para nombrarlos; también puedes ver el id completo haciendo clic
en el texto truncado.

En una máquina nueva se puede sembrar sin editar el JSON:

```powershell
setx MODEL_ROUTER_PROVIDER_ID "<id-del-proveedor>"
setx MODEL_ROUTER_PROVIDER_LABEL "Nombre visible"
```

## 4. Fallback chains / Cadenas de fallback

Each role and subagent can have a list of secondary models (`fallback`). **There is no
automatic runtime retry**: the chain is projected as a permission inside the policy the
session receives (`policyProse`), which adds «si no responde, puedes usar: …» next to the
pinned model. The agent decides to use it when the primary fails or is unavailable. They
are configured from the panel in the **Routing** tab (the "fallback" section under each
model) or manually in `routing.json`:

```json
"roles": {
  "orchestrate": {
    "model": "deepseek-v4-flash",
    "fallback": ["glm5.3-flash", "qwen3.8-flash"],
    "effort": "high"
  }
},
"subagents": {
  "agents": {
    "explore": {
      "model": "qwen3.8-flash",
      "fallback": ["deepseek-v4-flash"],
      "effortLevel": "low",
      "modelPolicy": "required"
    }
  }
}
```

Cada rol y subagente puede tener una lista de modelos secundarios (`fallback`). **No existe reintento automático del runtime**: la cadena se proyecta como permiso dentro de la política que recibe la sesión (`policyProse`), que añade «si no responde, puedes usar: …» junto al modelo fijado. El agente decide usarla cuando el principal falla o no está disponible. Se configuran desde el panel en la pestaña **Routing** (sección "fallback" bajo cada modelo) o manualmente en `routing.json`:

```json
"roles": {
  "orchestrate": {
    "model": "deepseek-v4-flash",
    "fallback": ["glm5.3-flash", "qwen3.8-flash"],
    "effort": "high"
  }
},
"subagents": {
  "agents": {
    "explore": {
      "model": "qwen3.8-flash",
      "fallback": ["deepseek-v4-flash"],
      "effortLevel": "low",
      "modelPolicy": "required"
    }
  }
}
```

### Router failover / Failover de router (issue #838)

A router can opt into an automatic failover chain with `fallbackOrder` in `routing.json`.
The default is absent/empty, which means **no failover** — behavior is unchanged unless you
opt in:

```json
{
  "name": "cheap-fast",
  "switching": "manual",
  "routes": [{ "name": "execute", "models": ["glm5.3-flash"] }],
  "fallbackOrder": ["qwen3.8-flash", "deepseek-v4-flash"]
}
```

When the pinned provider of a route answers with a 5xx status or times out, the runtime
retries **exactly once** with the first alternate; 4xx answers and validation errors are
never retried. The failover is never silent: the result carries `servedBy` (which model
actually served), `fallbackUsed`, and an `attempts` trail, and `policyProse` states the
chain explicitly. Concurrent attempts onto the same provider are coalesced through the
shared single-flight module (issue #836).

Since issue #852 the chain is **wired into the real provider call sites**: the
delegation stages of the `plan-then-execute` and `router-decide` workflows (every
stage call through `ctx.agent`) run through it, strictly gated on the explicitly
configured `fallbackOrder` — with it absent the workflow behaves exactly as before
and adds no hot-path work. The workflow result reports the outcome per stage:
plan-then-execute carries a `failover` key (`enabled` plus `servedBy`/`fallbackUsed`
per stage), router-decide carries `servedBy`/`fallbackUsed` at the top level, and
every fallback is also stated in the extension log. Catalog and enrichment fetches
are not model-pinned provider calls, so failover does not apply to them; the
loopback server only serves configuration/catalog APIs and makes no provider calls
of its own, so there is no provider response surface over HTTP to report on.

Since issue #858 the router list and the router editor expose the chain in the UI:
each router card shows its configured `fallback` chain, and the editor edits it with
the same catalog picker used by the routing tab. Empty chain means no failover, and
`/routers/save` revalidates the ids against the catalog before persisting.

Un router puede activar una cadena de failover automático con `fallbackOrder` en
`routing.json`. El default es ausente/vacío, lo que significa **sin failover**: el
comportamiento no cambia salvo que se opte explícitamente. Si el proveedor fijado de una
ruta responde con un 5xx o se agota el tiempo, el runtime reintenta **exactamente una
vez** con el primer alternativo; las respuestas 4xx y los errores de validación nunca se
reintentan. El failover nunca es silencioso: el resultado lleva `servedBy` (qué modelo
sirvió de verdad), `fallbackUsed` y una traza `attempts`, y `policyProse` declara la
cadena explícitamente. Los intentos concurrentes sobre el mismo proveedor se
coalescen mediante el módulo single-flight compartido (issue #836).

Desde la issue #852 la cadena está **conectada a los puntos de llamada reales al
proveedor**: las etapas de delegación de los workflows `plan-then-execute` y
`router-decide` (toda llamada de etapa vía `ctx.agent`) pasan por ella, estrictamente
condicionada a un `fallbackOrder` configurado explícitamente — sin él el workflow se
comporta exactamente igual que antes y no añade trabajo en la ruta caliente. El
resultado del workflow reporta el outcome por etapa: plan-then-execute lleva una clave
`failover` (`enabled` más `servedBy`/`fallbackUsed` por etapa), router-decide lleva
`servedBy`/`fallbackUsed` en el nivel superior, y cada fallback también se declara en
el log de la extensión. Las fetchs de catálogo y enriquecimiento no son llamadas
fijadas a un proveedor, así que el failover no aplica a ellas; el servidor loopback
solo sirve APIs de configuración/catálogo y no hace llamadas a proveedores por su
cuenta, así que no hay superficie de respuesta HTTP del proveedor que reportar.

Desde la issue #858 la lista de routers y el editor de router exponen la cadena en la
UI: cada tarjeta de router muestra su cadena `fallback` configurada, y el editor la
edita con el mismo picker de catálogo que usa la pestaña de routing. Una cadena vacía
significa sin failover, y `/routers/save` revalida los ids contra el catálogo antes
de persistir.

Desde la issue #877 el canvas expone la traza reportada: la pestaña de routing
muestra una sección «Trail de failover» con `servedBy`, `fallbackUsed` y la lista
`attempts` del último resultado de enrutado que reportó el servidor. Los valores
no reportados se pintan como «n/a» y nunca rompen el layout; el texto `error`
crudo de un intento nunca se expone (`renderer/failover-trail.mjs` fija el
contrato de saneado).

Since issue #877 the canvas surfaces the reported trail: the routing tab shows a
«Failover trail» section with `servedBy`, `fallbackUsed` and the `attempts` list of
the latest routing result the server reported. Values that were not reported render
as «n/a» and never break the layout; the raw `error` text of an attempt is never
surfaced (`renderer/failover-trail.mjs` pins the sanitization contract).

### Free text in route criteria / Texto libre en los criterios de ruta (issue #856)

EN: The free-text fields of a router (`displayName`, route `name`, `when`, `guidance`,
`fallbackOrder`) are sanitized before they are interpolated into the injected
`<model-routing-policy>` prose and the decider prompt: newlines and control characters
are collapsed into spaces and `<`/`>` are escaped, so a config value cannot close the
section or forge new prompt lines. Note that importing a profile whose `when`/`guidance`
contains free text still means **trusting that config**: sanitization prevents prompt
section breakout, not malicious instructions inside a router you chose to import.

ES: Los campos de texto libre de un router (`displayName`, `name` de ruta, `when`,
`guidance`, `fallbackOrder`) se sanitizan antes de interpolarse en la prose
`<model-routing-policy>` inyectada y en el prompt del decisor: los saltos de línea y
los caracteres de control se colapsan a espacios y `<`/`>` se escapan, de modo que un
valor de config no puede cerrar la sección ni forjar líneas nuevas del prompt. Ten en
cuenta que importar un perfil cuyo `when`/`guidance` contenga texto libre sigue
significando **confiar en esa config**: la sanitización evita la fuga de secciones del
prompt, no las instrucciones maliciosas dentro de un router que decidiste importar.

### Profile export/import / Exportación e importación de perfiles (issue #879)

EN: Routing profiles (the whole routing document, a single router, or a bulk
selection) can be exported from the router panel and re-imported on another
machine. Exports are validated, whitelisted JSON: secret-like keys (`token`,
`api_key`, …) are stripped and every response is `Cache-Control: no-store`.
Imports validate strictly before writing anything — format, version, unknown
fields, model pins against the live catalog (`pins-unconfirmed`) and, since
#879, **prompt safety**: free-text fields (`displayName`, `description`, route
`when`/`guidance`) that carry raw control characters or a forged
`<model-routing-policy>` section delimiter are rejected with a curated error
(`profile-prompt-unsafe`) that never echoes the payload, and a rejected import
never partially applies. Note that passing prompt-safety validation does not
make a profile benign: a `when`/`guidance` value with no delimiters or control
characters can still carry malicious instructions — importing free text always
means **trusting that config** (see #856 above).

ES: Los perfiles de enrutado (el documento completo, un router individual o una
selección bulk) se pueden exportar desde el panel de routers y reimportar en
otra máquina. Las exportaciones son JSON validado con whitelist: las claves
tipo secreto (`token`, `api_key`, …) se eliminan y todas las respuestas llevan
`Cache-Control: no-store`. Las importaciones validan de forma estricta antes de
escribir nada — formato, versión, campos desconocidos, pines de modelo contra el
catálogo vivo (`pins-unconfirmed`) y, desde la #879, **seguridad de prompts**:
los campos de texto libre (`displayName`, `description`, `when`/`guidance` de
ruta) que contengan caracteres de control crudos o un delimitador de sección
`<model-routing-policy>` forjado se rechazan con un error curado
(`profile-prompt-unsafe`) que nunca refleja el payload, y una importación
rechazada nunca se aplica parcialmente. Ten en cuenta que pasar la validación
de seguridad de prompts no hace benigno un perfil: un `when`/`guidance` sin
delimitadores ni caracteres de control puede seguir llevando instrucciones
maliciosas — importar texto libre siempre significa **confiar en esa config**
(consulta la #856 más arriba).

## 5. Environment variables / Variables de entorno

All environment variables the runtime reads are declared in a single schema in
`model-router/routing/env.mjs` (issue #495) — it is the only module that touches
`process.env`. Each variable has an explicit default; when a **critical** variable
is missing, a warning is printed on stdout once per process. The table also lists
variables used by the scripts (such as `MODEL_ROUTER_DATA_OUT` and `E2E_TIMEOUT_MS`).

Todas las variables de entorno que lee el runtime están declaradas en un único
schema en `model-router/routing/env.mjs` (issue #495): es el único módulo que toca
`process.env`. Cada variable tiene un default explícito; cuando falta una variable
**crítica**, se imprime un aviso en stdout una vez por proceso. La tabla incluye
además las variables usadas por los scripts (como `MODEL_ROUTER_DATA_OUT` y `E2E_TIMEOUT_MS`).

| Variable | Default | Purpose / Propósito |
| --- | --- | --- |
| `COPILOT_HOME` | `~/.copilot` | Root of the Copilot home (artifacts + routers). Critical path for persistence. / Raíz del home de Copilot (artifacts + routers). Ruta crítica para la persistencia. |
| `MODEL_ROUTER_PROVIDER_ID` | *(empty — warns)* | Provider id used for the out-of-box cheap-routing default. **Critical.** / Id del proveedor usado para el default de enrutado barato. **Crítica.** |
| `MODEL_ROUTER_PROVIDER_LABEL` | *(empty)* | Visible label for the external provider. / Etiqueta visible del proveedor externo. |
| `MODEL_ROUTER_DISABLED_PROVIDERS` | *(empty)* | Comma-separated provider ids excluded from the catalog and pin suggestions (kill-switch for graceful degradation). Removing an id reactivates the provider on the next fetch. / Ids de proveedor separados por comas excluidos del catálogo y de las sugerencias de pin (kill-switch para degradación graceful). Quitar un id reactiva el proveedor en la siguiente petición. |
| `MODEL_ROUTER_LATENCY_PROBE` | `"0"` | Opt-in kill-switch for the latency probe that reorders the failover chain by measured latency (issue #919): `1` enables the pure `failover-latency.mjs` probe (timeout + static fallback, never blocks the main response); measurements surface in the `latencies` field of `GET /failover/export` and in the latency column of the `GET /compare/models` comparator (issue #943, «n/d» while the probe is off). / Kill-switch opt-in de la sonda de latencia que reordena la cadena de failover por latencia medida (issue #919): `1` activa la sonda pura `failover-latency.mjs` (timeout + fallback estático, nunca bloquea la respuesta principal); las medidas se exponen en el campo `latencies` de `GET /failover/export` y en la columna de latencia del comparador `GET /compare/models` (issue #943, «n/d» mientras la sonda esté apagada). |
| `MODEL_ROUTER_LATENCY_HISTORY_MAX` | `"500"` | Cap on the persisted latency-probe sample ring (`latency-history.json`, issue #961) that feeds the `trend` column of `GET /compare/models`; oldest samples rotate away past the cap, invalid/non-positive values fall back to the default with a warning. / Cota del anillo persistido de muestras de la sonda de latencia (`latency-history.json`, issue #961) que alimenta la columna `trend` de `GET /compare/models`; las muestras más antiguas rotan al superar la cota, los valores inválidos/no positivos vuelven al default con un aviso. |
| `MODEL_ROUTER_DEBUG_STACK` | `"0"` | `1` restores full stack traces in the local error log. / `1` restaura stack traces completos en el log local. |
| `COPILOT_ROUTER_PROFILE_STARTUP` | `"0"` | `1` enables the startup profiler (stderr output). / `1` activa el profiler de arranque (stderr). |
| `COPILOT_ROUTER_FSYNC` | `"0"` | `1` fsyncs the tmp before rename (requires `NODE_ENV=test`). / `1` hace fsync del tmp antes del rename (requiere `NODE_ENV=test`). |
| `COPILOT_ROUTER_FS_INJECTION` | `"0"` | `1` arms the test-only fault-injection seam (requires `NODE_ENV=test`). / `1` activa el seam de inyección de fallos solo para tests (requiere `NODE_ENV=test`). |
| `COPILOT_ROUTER_TMP_GC_MS` | `"120000"` | Orphaned-tmp GC threshold in ms (clamped to a 1 s floor). / Umbral del GC de tmp huérfanos en ms (con piso de 1 s). |
| `NODE_ENV` | *(empty)* | `"test"` is the second gate of the test-only seams. / `"test"` es el segundo candado de los seams de test. |
| `MODEL_ROUTER_DATA_OUT` | `model-router/data/models-enriched.json` | Output path for the `build-data` script: where the enriched models JSON is written/read (read at `scripts/build-data/context.mjs:29`, constrained to stay inside the repo root at `scripts/build-data.mjs:47`). Use it in tests/e2e to separate the data dir from the real runtime. / Ruta de salida del script `build-data`: dónde se escribe/lee el JSON de modelos enriquecidos (lectura en `scripts/build-data/context.mjs:29`, restringida a la raíz del repo en `scripts/build-data.mjs:47`). Úsala en tests/e2e para separar el data dir del runtime real. |
| `E2E_TIMEOUT_MS` | `480000` | Wall-clock budget (ms) for `npm run e2e` (default 8 min, issue #584, read in `scripts/e2e.mjs`): on exceed, the run aborts with exit 1 instead of burning the CI job timeout. Invalid values (non-numeric or ≤ 0) fall back to the default with a warning. / Presupuesto de tiempo real (ms) para `npm run e2e` (default 8 min, issue #584, lectura en `scripts/e2e.mjs`): al superarlo, la corrida aborta con exit 1 en vez de consumir el timeout del job de CI. Los valores inválidos (no numéricos o ≤ 0) vuelven al default con un aviso. |
| `ROUTE_RATE_LIMITS_JSON` | *(empty — frozen defaults)* | JSON object overriding `DEFAULT_ROUTE_RATE_LIMITS` (per-route budgets, requests per minute, issue #814): keys must be pathnames (`/...`) and values non-negative integers. A `0` value is a kill-switch — that route stays ungated. Anything else (unparsable, non-object, negative/fractional value) falls back to the frozen defaults with a warning. / Objeto JSON que sobrescribe `DEFAULT_ROUTE_RATE_LIMITS` (presupuestos por ruta, peticiones por minuto, issue #814): las claves deben ser pathnames (`/...`) y los valores enteros no negativos. Un valor `0` es un kill-switch — esa ruta queda sin gate. Cualquier otra cosa (JSON inválido, no-objeto, valor negativo/fraccionado) vuelve a los defaults congelados con un aviso. |
| `ROUTER_METRICS_MAX_ROUTERS` | `200` | Cap on the per-router metrics map (issue #798/#814): beyond this many router names the least-recently-used bucket is evicted. Invalid values (non-integer or ≤ 0) fall back to the default with a warning; there is no kill-switch (pure memory hardening). / Cap del mapa de métricas por router (issue #798/#814): superado este número de nombres de router se expulsa el bucket LRU. Los valores inválidos (no enteros o ≤ 0) vuelven al default con un aviso; no hay kill-switch (es pura dureza de memoria). |

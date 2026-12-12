# copilot-model-router

Canvas extension for the **GitHub Copilot** desktop app: it decides which AI model is
used for each kind of task, so bulk work does not end up on premium models because of
`Auto`.

Read this in other languages: [ES](README.md) | [EN](README.en.md)

## What's included

| Piece | What it does |
| --- | --- |
| **Model Router** canvas | Configure the model and reasoning effort for Orchestrate, Plan, Execute, and Verify, and pin a model and enforcement policy for each subagent. |
| Model catalog | Read live from the session, so it reflects your actual plan and providers. |
| **Comparative** tab | Public benchmark ranking, quality/price chart, one recommendation per subagent type, **filters by vendor and by model** and **estimated cost per model and router** (tokens × catalog price; «n/a» when the price is missing or incomplete). |
| **3D** tab | Three-dimensional map of the 70 measured models (quality, price and speed) with a reference frame, grid and axis labels. It starts with only the models you can actually pick and has its own filters for estimates, models without price and vendor. It is only loaded when the tab is opened. |
| `plan-then-execute` workflow | Orchestrate decomposes the task and supplies targets; Plan creates a detailed plan; Execute works in parallel; Verify independently checks the results. |
| **Routers** saved | Combine routes with `when` conditions in VS Code style and pin them with «Apply router»; export and import profiles and undo changes from history. |
| Failover trail | Shows the latest failover-aware routing result: which model served the request, whether the fallback chain was used, and the attempts. |
| Router health (issue #890) | The «Health» section of the routers panel: stale-id drift, last failover, active pins, and metrics, with no extra work in the routing hot path. |
| **Guide** tab | Usage guide and data sources with a router decision playground for deterministic dry-runs. |
| Subagent settings | Applied to the live session via `session.rpc.tools.updateSubagentSettings`. |
| Policy block | At session start a `<model-routing-policy>` block is injected so the agent routes on purpose. |
| Data snapshot | `model-router/data/models-enriched.json`: vendor, price, benchmark notes and speed for 279 models, regenerated every week by a GitHub Action. |

## Default workflow routing

The four workflow roles use these model IDs by default. They remain configured even if
the current live catalog does not list them; the workflow does not silently substitute a
different model. A user can still override each model from the canvas or workflow args.

| Stage | Model | Reasoning effort |
| --- | --- | --- |
| Orchestrate | `deepseek-v4-flash` | `high` |
| Plan | `glm5.3-flash` | `max` |
| Execute | `qwen3.8-flash` | `low` |
| Verify | `mimo-v2.6-flash` | `medium` |

Orchestrate produces a task decomposition and targets for Plan only. It must not implement
changes. Plan receives the orchestration summary and targets, then produces a detailed,
implementation-ready plan. When explicit targets are provided, they remain the Execute
units and are also included in the planning targets.
Orchestrated targets are required to be self-contained and pairwise non-overlapping;
dependent or conflicting changes must be grouped into one target before Execute runs
its units in parallel.

The six built-in subagents (`explore`, `task`, `general-purpose`, `code-review`,
`research`, `security-review`) retain their independently configured routing. Missing
Orchestrate settings in older `routing.json` files are filled from the defaults without
replacing existing Plan, Execute, Verify, or subagent settings.

Resetting routing writes the built-in defaults and replaces customized role settings.

### *Enforcement* column

Every subagent row has an **Enforcement** dropdown with three options:

| Value | Effect |
| --- | --- |
| `required` | The pin is **mandatory**: if the agent asks for another model in the `task` tool call, the request is rejected and the pinned model is used. |
| `preferred` | The pin is the **default option**, but an explicit `model` in the call wins. |
| *inherit* (empty) | `modelPolicy` is not written; the runtime's default behaviour applies. |

`inherit` deletes the key from the configuration file instead of writing a value, so the
subagent entry behaves as if this extension had never touched it.

## Routers (VS Code style)

A **router** is a reusable definition of model routes: each route has a name, a list of
models, an optional `effort` and a `when` criterion describing which kind of task should
take that route. Routers are persisted in
`$COPILOT_HOME/extensions/model-router/routers/*.json` (outside `routing.json`, one file
per router) and managed from the canvas **Routers** tab.

- **Save / delete / undo**: every change in `routers/` leaves a snapshot in
  `routers.bak/undo-<n>/`, so the **Undo** button rewinds the last chained change one step
  at a time: several undos are possible (the stack holds at most 10 levels). The only
  exception is the first router created over an empty folder with no prior history: there
  is no earlier state to capture, so no level is pushed and that creation is not undoable.
  Each snapshot is a full picture of `routers/`, so routers created after the snapshot do
  disappear when you undo. The tab always reports how many undos remain. With the stack
  exhausted, `POST /routers/undo` answers `400` with «No hay una versión anterior de los
  routers que deshacer» instead of an empty success; if what remains are snapshots that
  already match the current state, the message is «No hay cambios que deshacer».
  The previous-snapshot search uses a *backoff*
  capped at 50 iterations with 5 ms between attempts, which bounds the maximum latency at
  ≈6.1 seconds in the worst case (issue #237; exact bound 6125 ms, documented in #246). The
  undo stack depth is cached to avoid re-scanning the directory on every read (issue #196).
  There is concurrency control: if the routers changed since the revision you know about,
  the save is rejected with a 412 instead of overwriting someone else's change. Write
  serialization is **reliable across processes** since #823: on top of the in-process
  mutex (#167), `withRoutersLock` composes the cross-process lock file
  `${ROUTERS_DIR}.lock` (exclusive-create `open(..., "wx")`, live-PID probe, stale-lock
  TTL — the same mechanism as `routing.json` since #523), so every canvas window —its own
  loopback server over the same `routers/`— waits for the writer's lock, re-checks the
  revision at the commit point and the loser gets a deterministic 412 (before #823
  cross-process protection was best-effort, limit documented in #182; see *Loopback
  server security*). The `baseRevision` that is sent is always the revision of
  `routers/`: applying a router, which only touches `routing.json`, does not change it.
- **Append-only history and per-router metrics (issue #786)**: the server keeps an append-only
  in-memory log of every successful routing change (router save/delete/undo, profile import,
  applying a router, and routing save/reset/undo) with bounded rotation: past 50 entries
  (`ROUTING_HISTORY_MAX`) the oldest are dropped; failed changes never enter the history.
  Alongside the log it counts per-router metrics (`applyOk`, `applyFail`, `importOk`) plus
  totals, where `undoOk` lives only in totals because undo has no router identity.
  `GET /routers/metrics` exposes them read-only as `{ history, metrics }` and, unlike the rest
  of the GETs, requires `X-Router-Token`: without a valid token it answers `401`, and the reply
  carries `Cache-Control: no-store`. The log and the counters are **pure in-memory state by
  design**: they are never written to disk, so restarting the server (or the extension) resets
  them to zero — `GET /routers/metrics` serves `{ history: [], metrics }` empty again, with no
  way to recover them after the restart (issue #821).
- **Failover trail JSON export (issue #891)**: `GET /failover/export` serves a JSON
  payload ready for offline analysis: the latest failover trail (the same one the canvas
  renders), a bounded trail history (`{ at, trail }`, FIFO rotation of 50 in-memory
  entries) and the routing-change history of #786/#898. Like `GET /routers/metrics`, it
  requires `X-Router-Token` (without a valid token it answers `401`) and the reply
  carries `Cache-Control: no-store`. The optional `limit` parameter (positive integer,
  clamped to 200; an invalid value answers `400` with the stable code
  `failover-export-bad-limit`) trims both histories, and the payload never exceeds
  128 KB: when it would, the oldest trails are dropped and, if it still does not fit,
  the server answers `400` with `failover-export-too-large`. Everything in the export is
  already sanitized by `failover-trail.mjs` and by the routing history — no provider
  error text and no secrets ever leave in it.
- **Optional latency probe for failover (issue #919)**: opt-in kill-switch
  `MODEL_ROUTER_LATENCY_PROBE=1` (default OFF). When enabled, the pure module
  `failover-latency.mjs` measures each failover-chain model's latency with a timeout
  and records the measurements in a bounded snapshot of the trail store; the failover
  order is reordered by ascending latency and unmeasured models (timeout or error)
  keep their static position — the probe never blocks the main response. The
  measurements are exposed offline in the `latencies` field of
  `GET /failover/export` (`{ model, latencyMs }`, no provider text).
- **Model comparator `GET /compare/models` (issues #943/#961/#979)**: token-guarded
  endpoint (`X-Router-Token`; `401` without a valid token, 30/min budget and
  `Cache-Control: no-store`) that merges the catalog with the latency probe: one row
  per model with cost (`input`/`output`), `latencyMs` («n/d» while the probe is off)
  and `trend` aggregated from the persisted sample ring (`latency-history.json`,
  issue #961). Since #979 the `trend.recent` field carries the ring tail (≤24 rounded
  latencies, oldest-first) that the renderer draws as a decorative text sparkline in
  the trend column — no extra network calls. Full contract in
  [`docs/architecture/server.md`](docs/architecture/server.md) and
  [`docs/server-internals.md`](docs/server-internals.md).
- **Lazy panel chunks (issues #920 → #981)**: heavy panels are not embedded in the
  inline entry: they ship on-demand as `/panels/<name>.js` (allow-list
  `PANEL_CHUNK_NAMES` in `model-router/server/routes/meta.mjs`, assembled by
  `model-router/server/panels-lazy.mjs`) and are loaded by `ensurePanelChunk` when the tab
  activates. Round 3 (#981) moved the routers bucket (69,953 bytes) out of the eager
  bundle, shrinking it from 229,879 to 162,203 bytes; the budget in
  `scripts/renderer-bundle.baseline.json` (5% margin) fails any regressing
  reintroduction. Detail in
  [`docs/architecture/renderer.md`](docs/architecture/renderer.md).
- **Canvas «Historial» panel (issue #915)**: the routers tab gains a «Historial»
  panel that lists the durable change log of #786/#898 via `GET /routers/history`
  (token-guarded, optional curated `limit` —positive integer clamped to 200; an
  invalid value answers `400` with `routers-history-bad-limit`—; `{ at, event,
  router }` entries newest-first) and a «Restaurar» button that runs
  `POST /routers/history/restore`. Restore pops the newest undo snapshot behind a
  guarded `baseRevision` check: when another window already saved, the server
  answers the usual curated `412` and the canvas adopts the server state; an empty
  stack answers `400` `no-undo-snapshot`. Every confirmed restore is recorded in
  the log as `router-restore`.
- **routing.json import with preview (issue #916)**: `POST /routing/import` mirrors
  the export: the body (`{ routingText }` or `{ document }`, plus `dryRun:
  true/false` + `confirm: true` + optional `baseRevision`) is validated against the
  live catalog before anything touches disk. The **dry-run is the default mode**: it
  answers `200 { dryRun: true, preview, revision }` with a field-level diff (values
  under secret-looking keys —`token`/`secret`/`password`— always redacted to
  `[redacted]`) and **persists nothing**. Applying requires the double opt-in
  (`dryRun: false` + `confirm: true`), revalidates inside the cross-process lock and
  shares the `412` revision-conflict contract with `POST /routing`. A malicious
  document answers `4xx` with a curated `ClientError` and stable codes
  (`routing-import-too-large`, `routing-import-bad-json`, `routing-import-invalid`,
  `routing-import-unknown-fields`); model pins are catalog-confirmed (#388) and the
  `activeRouter` prompt-safety gate is reused from `profiles.mjs` (#879/#892). The
  per-route budget is 30/min, consistent with `/failover/export`, and every reply
  carries `Cache-Control: no-store`. The canvas adds an **Import routing.json**
  section with «Preview» and «Apply» (enabled only after a valid preview).
- **Transactional rename and startup reconciliation (issues #167/#178)**: renaming a
  router is a journalled swap. The intent (`from`, `to`, new and previous content) lands
  first in a hidden `.rename-*` sidecar inside `routers/`, then a single atomic `rename`
  makes the new name appear at the exact instant the old one disappears, so the two names
  never coexist. Every mutation settles pending journals first under the serialisation
  mutex, **and so does the server startup**: `startServer` awaits `reconcileRouters()`
  before the server can serve any routers read. A process that died mid-rename therefore
  no longer leaves the directory inconsistent (new content under the old name plus an
  orphan journal) until the user saves again — it converges on its own when the extension
  restarts. A failing reconcile never blocks startup (it goes to the local log and the
  next mutation retries it), and an unreadable journal or one carrying unsafe names is
  dropped without touching any router.
- **Applying a router**: the *Apply router* button translates the router's routes into
  per-role pins in `routing.json` (orchestrate/plan/execute/verify) using the `when`
  criteria and the model catalog. Model IDs that do not exist in the catalog **are
  reported, never substituted**: the operation fails visibly instead of pinning an
  invented model. It also stores an `activeRouter` snapshot in `routing.json` so the
  workflow knows which router was active. If, after applying, saving or deleting, the
  panel cannot refresh the list, it says so in the tab status (in yellow) and keeps working
  with the last known revision instead of silently moving forward with doubtful data. In
  the save case, the list is additionally synced with the canonical router returned by the
  save response itself, so the router you just saved is visible even if the refresh fails
  (issue #121). Before writing anything, the button asks `GET /routers/apply-preview` for a
  dry run and shows a modal with the per-role diff (from → to), the active router and the
  unconfirmed ids; nothing is persisted until you confirm (issue #772). The guide tab also
  includes a **playground** (`GET /routers/playground`, issue #896): you type a prompt and
  the canvas shows which route, model and `effort` a router would choose — a deterministic
  dry-run that calls no provider and writes nothing to disk.
- **`auto` switching + explicit decider**: if the router uses `switching: "auto"`, the
  *plan-then-execute* workflow queries a cheap model (the `execute` role) at every stage
  with a strict JSON decision prompt; the chosen route sets the model and the `effort` for
  that stage. If the decider does not return something parseable, the run falls back to the
  role's model without interrupting the workflow. There is also the **`router-decide`**
  workflow (registered as a tool) to ask a single decision to the active router or one
  given by name, without executing anything.
- **Per-router export/import (issue #736)**: **Export** on a router card downloads a
  portable single-router profile (`GET /routers/export-router`) built from strict field
  whitelists, so no secret-like key can ever leave the machine. Importing a JSON file
  with that format (`POST /routers/import-router`) validates it strictly — shape,
  `format`, `version` (never echoed back), unknown fields, injected secrets and model
  pins against the live catalog — and answers a curated `400` on anything malformed;
  the write honors `baseRevision` (**412** on conflict) and reverts through the usual
  **Undo** stack.
- **Bulk import DoS caps (issue #764)**: `POST /routers/import-bulk` rejects an
  oversized request before validating or writing anything — more than
  `ROUTER_BULK_IMPORT_MAX_ITEMS` routers (200 by default) or a payload larger than
  `ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES` (2 MiB by default, UTF-8 bytes of the
  received profile) — answering a curated `400`
  (`bulk-router-profile-too-many-items` / `bulk-router-profile-payload-too-large`)
  without ever echoing the rejected payload. The 2 MiB cap effectively binds only
  direct module invocations: over HTTP `readBody` rejects bodies above
  `MAX_BODY_BYTES` (256 KiB) first, and the invariant "bulk cap >= MAX_BODY_BYTES"
  is locked by `model-router/test/bulk-cap-coherence.test.mjs` (issue #791).
- **Fallback chain and failover in the UI (issues #858/#852)**: each router card shows
  its configured `fallback` chain and the router editor edits it with the same catalog
  picker used by the routing tab; an empty chain means no failover, and
  `POST /routers/save` revalidates the ids against the catalog before persisting
  (`pins-unconfirmed` if any id cannot be confirmed). Failover is opt-in via
  `fallbackOrder`: a single retry on 5xx/timeout, and the workflow result reports
  `servedBy`/`fallbackUsed` (plus the `attempts` trail); the routing tab paints that
  trail («Failover trail») from the latest result the server reported. The full
  detail lives in [`docs/configuration.md`](docs/configuration.md).
- **Known limit**: the decider is only consulted in the stages of the internal workflow
  (`planThenExecute`); its decision does not rewrite external subagent pins.

## How a model reaches a subagent

Resolution order, from highest to lowest priority:

1. Explicit `model` in the `task` tool call
2. Live session override (`updateSubagentSettings`) ← what this extension applies
3. `settings.json` → `subagents.agents.<name>` (what `/subagents` writes)
4. Agent frontmatter
5. Inherited from the parent

`modelPolicy` decides what happens when step 1 collides with step 2 or 3:

- `"preferred"` (the runtime default) → the step 1 override wins; the pin is only a
  suggestion and the agent can escalate to a premium model.
- `"required"` → the step 1 override is rejected; the pinned model is always used.

## Session catalog and model diagnostics

The **Catalog** canvas tab shows the exact model IDs and provider labels returned by
the current session's `session.rpc.model.list()`, the catalog source, and its last
refresh timestamp. A diagnostics table compares each configured workflow role *and* each
pinned subagent (with its `modelPolicy`) against that list. **Listed by live runtime** means the exact ID was returned by the session;
it does not test credentials, endpoint connectivity, or inference. **Not exposed by this
session** means only that this session's list omitted it; it does not prove that the
provider or model is absent from the desktop app's settings.

The refresh button bypasses the extension's catalog cache. If the RPC fails, the
fallback catalog is explicitly marked as display-only and all role availability is
reported as unknown rather than available.

The Copilot SDK documentation describes `onListModels` as a callback on a
`CopilotClient` instance. It replaces that client's `models.list` RPC, but this extension
joins an already-running session; it cannot register a callback on the app-owned client.
The current extension API also does not expose a supported provider-registry or
credential-store reader. Therefore provider settings cannot be used here as evidence
that this session can invoke a model.

The policy injected into the session uses the saved model IDs and settings; the live
catalog is diagnostic only and never silently substitutes a different model.

Model IDs are normalized against the catalog whenever routing is saved, loaded, or
reset: a bare ID that exactly one catalog model carries (for example `qwen3.8-flash`)
is persisted as that model's canonical provider-qualified ID, because the runtime cannot
resolve a bare BYOK ID and silently routes the call somewhere else even under
`modelPolicy: "required"`. An ID that already carries a provider prefix is never
remapped onto another provider, and an ambiguous or unknown ID is left verbatim rather
than guessed. Loading heals in memory only, so a previously saved file is not rewritten
until the next save; with no catalog available, nothing changes.

Stale-ID (drift) detection for saved routers: **opt-in** and off the hot path.
`routerDecide` never checks the catalog; detection is invoked explicitly via
`GET /routers/drift` (the loopback server endpoint, `no-store`, with its own rate-limit
budget) or the `checkRouterDrift()`/`findRouterDrift()` API. The result lists the
routers whose model ids the live catalog can no longer confirm (unknown qualified
id or ambiguous bare id), cached for 60 s (`ROUTER_DRIFT_TTL_MS`);
`?force=1` or `checkRouterDrift({ force: true })` forces a re-read. With an empty
catalog nothing is reported (`checked: false`), same as the strict normalizer's no-op:
a catalog blip never fabricates false alarms nor hides a router.

To add providers, open **Settings → Model providers → Add provider** in the GitHub
Copilot desktop app, save its endpoint and model, then select that model in the app's
model picker. For the standalone CLI, add provider and model entries to
`~/.copilot/providers.json` (or configure `COPILOT_PROVIDERS_CONFIG`) and restart the
CLI. The CLI configuration can contain plaintext credentials; keep it private and do
not commit or copy credentials into this extension. See the [Copilot app
guide](https://docs.github.com/en/copilot/how-tos/github-copilot-app/add-llm-models)
and [Copilot CLI guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models).

> The cascade that resolves vendor, price and benchmark notes when the runtime does not publish them is in [`docs/catalog-ui.md`](docs/catalog-ui.md).
> How the data snapshot is built from three key-free public sources (with the official counters below) is documented in [`docs/model-data.md`](docs/model-data.md).

<!-- model-counts:start -->
Generated by `scripts/check-readme-i18n.mjs --write-en` from `meta.counts`.

Result: **279 models, 279 with vendor, 240 with price, 70 with benchmarks and 57 with speed**.
<!-- model-counts:end -->

> Credit for every figure, the legal basis for the reuse, the meaning of the `~` tilde and models with no public price are in [`docs/model-data.md`](docs/model-data.md).
> The per-role recommendation formula (weights, normalization against the public ranking and ties) is in [`docs/catalog-ui.md`](docs/catalog-ui.md).
> The `refresh-data.yml` schedule and its no-direct-push-to-`main` policy are in [`docs/model-data.md`](docs/model-data.md).
> The SHA-256 manifest (`model-router/data/manifest.json`) pinning third-party snapshots and downloads, and its CI gate, are in [`docs/model-data.md`](docs/model-data.md).
> The vendor and estimated/no-price filter bar of the **Comparativa** tab is documented in [`docs/catalog-ui.md`](docs/catalog-ui.md).
> The axes, per-vendor colors, availability halos and the filters of the **3D tab** are in [`docs/catalog-ui.md`](docs/catalog-ui.md).

## Installation

**Align your runtime with CI (#738).** CI runs the main jobs on Node 22 (matrix
22/24 in `.github/workflows/test.yml`). Before touching code, run `nvm use` at
the repo root to read `.nvmrc` and align your local version; on Windows use the
equivalent (`fnm`, `volta` or `nvm-windows`). `engines.node` in `package.json`
is advisory (`>=22`): it does not block Node 26, but aligning dev and CI avoids
runtime drift like the one that masked the #734 bug.

### Option A — from the app (recommended)

Ask the Copilot agent to install the extension from this folder of the repo:

```
Instala esta extensión: https://github.com/svg153/copilot-model-router/tree/main/model-router
```

### Option B — script

```powershell
git clone https://github.com/svg153/copilot-model-router.git
cd copilot-model-router
./install.ps1
```

### Option C — manual

Copy the `model-router/` folder into `%USERPROFILE%\.copilot\extensions\`
(or `$COPILOT_HOME\extensions\` if you define that variable) and reload the extensions.

### Releases

Merges to `main` that touch `model-router/` automatically publish `vX.Y.Z`
releases (workflow `release.yml`): it bumps the version in `package.json`, tags the commit
and attaches a zip with `model-router/`, `install.ps1` and `package.json`. Since issue
#636 releases are batched per merge window: at most one release per 24 h window
(`RELEASE_WINDOW_HOURS`); the first push after the window publishes everything merged since
the last tag, and manual `workflow_dispatch` runs always release immediately. Since issue
#934 the bump follows semantic versioning driven by the commits merged since the last tag:
any commit with a `feat:` subject bumps the minor component (`1.0.194` → `1.1.0`); a
`BREAKING CHANGE` in the message or a bang type (`feat!:`) bumps major; the rest (`fix:`,
`docs:`, `chore:`, …) bumps patch. The classification lives in
`scripts/release-version.mjs` (`classifyBump`) and is applied by `release.yml` with
`--commits-from` over the last `v*` tag; without a readable tag it degrades to patch.
To install that exact version:

```powershell
$tag = "v1.0.1"  # replace with the version you want to install
gh release download $tag --repo svg153/copilot-model-router --pattern "*.zip"
Expand-Archive "model-router-$tag.zip" -DestinationPath release
cd release
./install.ps1
```

`--repo` makes the download independent of the working directory: it works outside a clone
and never resolves the wrong repository.

Since issue #945 each release also attaches `SHA256SUMS.txt` (published by
`scripts/publish-checksums.mjs` in the `release.yml` workflow). `install.ps1` exposes the
`-FromRelease -Version <tag>` switch: it downloads the release zip and its checksum file
from GitHub and verifies the SHA256 fail-closed — a digest mismatch, missing sums file or
missing entry aborts the installation without extracting anything. `-SkipChecksum` skips
verification but prints an explicit warning.

```powershell
./install.ps1 -FromRelease -Version v1.0.194
```

The version history lives in [`CHANGELOG.md`](CHANGELOG.md), kept in sync
automatically: after every release, `release.yml` prepends the new section and commits it
to `main` with a `[skip ci]` message so CI is not retriggered. `CHANGELOG.md` keeps only
the 5 newest releases; older ones are in [`CHANGELOG-history.md`](CHANGELOG-history.md).

If a step after the bump fails, the same workflow rolls the whole release back: it deletes
the tag and release and **reverts the bump commit with `git revert`** — never by rewriting
`main`'s history — so no drift is left between `package.json`, the tags and CHANGELOG
(issue #211).

The workflows and the release integrity gate are owned via
[`.github/CODEOWNERS`](.github/CODEOWNERS) (`@svg153`). The recommended branch protection
procedure that turns that ownership into a real gate (require a CODEOWNER review for
`.github/workflows/*` and `scripts/check-release-integrity.mjs`) lives in
[`docs/branch-protection.md`](docs/branch-protection.md).

Since issue #230 the same protection is also applicable and verifiable from the
command line, with no dependencies: `node scripts/apply-branch-protection.mjs --dry-run`
(read-only, reports the gap and exits 0 even when the rule is missing) and `--apply`
(PUT followed by a verification GET; exit 0 only if both agree).
`npm run apply:branch-protection` is the dry-run alias. The required
status-check contexts are enumerated from the real check-runs of a CI-covered pull
request (`lint`, `release-integrity` and the four `test` matrix legs).

## Usage

Open the **Model Router** panel from the canvas, change what you want and press
**Aplicar routing**. It is saved in `artifacts/routing.json` inside the extension folder
and applied to the session immediately. **Restaurar por defecto** returns to the factory
values.

Once `routing.json` is written, pushing the settings to the live session and the SSE
broadcast to open windows are steps *after persistence*. If one of them fails, the save is
already real: the server answers **200 with the new revision** and a degraded warning
(instead of a 500 that would leave the client with an old revision and cause a spurious
412 on retry). The failure is recorded in the **routing diagnostics** and in the extension
log, never in the response body.

The panel explains itself: the **Cómo funciona** section summarizes what each part is and
what it affects, and below **Roles del workflow** and **Subagentes fijados** there is a
list with the meaning of *Effort* (the model's reasoning budget) and of each *Enforcement*
value (`required` / `preferred` / `inherit`).

The README ships in two languages and both are validated in CI: `npm run check:readme`
checks the figures in `README.md` against `meta.counts`, and `npm run check:readme:i18n`
additionally checks that `README.en.md` carries the same generated block and the same
mapped section structure (issue #231).

Invoke the four-stage workflow with:

```
plan-then-execute
args: {
  "task": "Implement the requested feature",
  "targets": ["optional execution unit"],
  "orchestrateModel": "...",
  "planModel": "...",
  "workerModel": "...",
  "verifyModel": "...",
  "verify": true
}
```

All model overrides are optional and default to the saved routing configuration.
Without `targets`, Orchestrate's decomposition targets become the Execute units.
Tests, lint, golden files and the end-to-end suites run on every PR; they are listed in [`docs/testing.md`](docs/testing.md), [`docs/ci.md`](docs/ci.md) and [`docs/e2e.md`](docs/e2e.md), and the golden-file workflow itself lives in [`docs/golden-files.md`](docs/golden-files.md).

### Commands

Every command exists in `package.json`; the table is kept in sync with the real
scripts (issue #589):

| Command | What it does |
| --- | --- |
| `npm run lint` | Static analysis with ESLint over the whole repo (`--max-warnings 0`). |
| `npm run typecheck` | Type checking with `tsc --noEmit`, without emitting files. |
| `npm test` | Unit test suite for `model-router/test/`. |
| `npm run test:isolated` | The same tests, but each file in an isolated process. |
| `npm run test:coverage` | Full suite with Node's experimental coverage. |
| `npm run test:coverage:check` | Coverage regression gate: fails when line/branch/function coverage drops below the floors documented in `docs/ci.md` (issue #374). |
| `npm run smoke` | Syntax smoke test: `node --check` over every `.mjs` in the repo. |
| `npm run e2e` | Real end-to-end: boots the loopback server and drives the flows. |
| `npm run e2e:renderer` | Renderer flows (client half) against the real server. |
| `npm run e2e:errors` | Error-path e2e: `scripts/e2e-errors.mjs` drives the sanitized error scenarios (issue #668). |
| `npm run e2e:bulk` | Bulk lifecycle in one step: `scripts/e2e-bulk.mjs` runs the bulk flows (export/import round-trip + full HTTP lifecycle, issue #802). |
| `npm run e2e:all` | Full e2e suite in one step: `smoke` + `e2e` + `e2e:errors` + `e2e:renderer`, fail-fast. |
| `npm run audit` | Dependency audit (`npm audit --audit-level=high`). |
| `npm run audit:retry` | Retries `npm run audit` up to 3 times with back-off, as in CI; a real vulnerability report fails without retrying. |
| `npm run goldens:check` | Checks the renderer golden pins in check mode. |
| `npm run goldens:guard` | Byte-exact guard (issue #922): regenerates the goldens into a temp dir and compares them byte-for-byte with the committed pins; never writes to the repo. |
| `npm run goldens:update` | Updates the golden files in write mode; requires explicit confirmation with `--yes` or `UPDATE_GOLDENS=1` (issue #261). |
| `npm run regen-golden` | Regenerates the golden files under supervision. |
| `npm run profile:startup:gate` | Measures the server startup cost and applies the performance gate. |
| `npm run check:readme` | Validates the README figures against `meta.counts`. |
| `npm run check:readme:i18n` | Validates ES/EN README parity (generated block and sections). |
| `npm run check:prepush` | Fast fully-offline gate (lint + docs commands + README checks); runs behind the opt-in pre-push hook, never the full suite (issue #788). |
| `npm run hooks` | Opt-in installer for the git hooks (`core.hooksPath=.githooks`); nothing installs automatically (issue #788). |
| `npm run check:release` | Checks release integrity. |
| `npm run check:docs:commands` | Docs gate: stale test prose and command-table parity with `package.json` (issues #768/#818). |
| `npm run docs:parity` | ES/EN docs parity gate: every level-1/2 heading of the bilingual docs must carry both languages (issue #939). |
| `npm run check:arch-sync` | Verifies the architecture docs stay in sync with the code (issues #691/#708). |
| `npm run validate:workflows` | Strict YAML validation of the GitHub Actions workflows (issue #660). |
| `npm run bench:server` | Loopback server benchmark (`scripts/bench-server.mjs`). |
| `npm run bench:renderer` | Renderer flow benchmark (`scripts/bench-renderer.mjs`). |
| `npm run bench:startup` | Server cold-start benchmark (process spawn → first 200 on `/data`, `scripts/startup-bench.mjs`, issue #840) plus request-path latency budgets — routing-resolution against an absolute p95 budget and the save+apply round-trip against a per-platform asymmetric band (strict ±15% degradation, improvement only below anchor×0.4) — (issue #880). |

When a command fails recurrently (`npm audit` retries in CI, startup perf-gate
failures or 412 lock conflicts), the runbook is the
[`docs/troubleshooting.md`](docs/troubleshooting.md) manual.

> **After cloning the repo**: the development hooks (`pre-push` and `commit-msg`)
> are not activated automatically. Run `npm run hooks` and verify with
> `git config core.hooksPath` (it should print `.githooks`). Details in
> [CONTRIBUTING.md](CONTRIBUTING.md) → «Activación de hooks» (issue #944).

## Configuration

`model-router/artifacts/routing.json` is the saved state. If the file is missing or
corrupted, the defaults from `routing.mjs` are used, so a broken JSON never breaks a run.

Before every write, a copy of the previous state is saved in
`artifacts/routing.json.bak`, and that copy is only overwritten if the current file can be
read and parsed. In other words: a broken JSON can **never** clobber a good backup. If
reading `routing.json` throws (anything other than "does not exist") or the JSON does not
parse, the `.bak` is recovered automatically instead of falling back to the defaults, so an
accidental *Restaurar por defecto* or a corrupted file can be undone by hand by copying the
`.bak` over the `.json`.

### Corrupt router: safe mode and recovery

If `routing.json` is damaged (truncated or invalid JSON) or cannot be read, the server
**does not fail**: it boots in *safe mode*.

- **Detection**: when `routing.json` is read at boot (or on the first read), JSON that
  does not parse emits one warning per process in the local extension log:
  `[model-router] routing.json está dañado; modo seguro: …`. The canvas never receives
  the internal detail.
- **Safe-mode behavior**: if `artifacts/routing.json.bak` exists and parses, that last
  valid copy is restored; otherwise the built-in defaults are used. The corrupt file is
  **not modified** on the read path.
- **No silent data loss**: any subsequent write (`POST /routing`, `/reset`,
  `/routers/import`, `undo`) quarantines the corrupt bytes in
  `artifacts/routing.json.corrupt` **before** overwriting them, and an `undo` never
  copies a corrupt file into the `.bak`. If the quarantine copy fails, the save aborts
  instead of destroying the bytes.
- **Manual recovery**: inspect `routing.json.corrupt` and restore your configuration by
  copying `routing.json.bak` over `routing.json` (or fixing the JSON by hand), or use
  *Restaurar por defecto* from the panel. The regression gate for this flow is
  `model-router/test/routing-corrupt-startup.test.mjs`.

Optionally, `COPILOT_ROUTER_FSYNC=1` hardens every atomic write: the tmp file is synced to
disk (`FlushFileBuffers` on Windows) before the `rename`, so a power loss cannot leave a
target whose bytes never reached the platter. It costs one extra disk round-trip per save,
which is why it is off by default; without the variable — or with any value other than
exactly `1` — writes keep the usual fast `writeFile` + `rename` path (issue #164).

The two undo endpoints share semantics (issue #141): `POST /undo` (`routing.json`) and
`POST /routers/undo` (`routers/`) answer `400` with a readable `ClientError` message both
when there is no previous copy and when the copy already matches the current state (a
no-op), instead of silently returning a `200` that changed nothing. The canvas shows that
notice in red and never reports a false success.

Saving configuration (`POST /save`, issue #388) also validates every model pin — each
role's and each subagent entry's `model` plus their `fallback[]` ids — against the live
catalog before persisting: a pin the catalog cannot confirm is rejected with `400` and a
readable `ClientError` (e.g. `roles.execute.model → «unknown-id»`), instead of being
persisted silently and routing to a different model at runtime. An empty catalog confirms
nothing (save is a no-op), a provider-prefixed id is always accepted and an ambiguous bare
id is invalid.

Renaming an existing router (`POST /routers/save` with `originalName`, issue #146) deletes
the previous file instead of leaving it orphaned: both names are validated with the same
regex as any save before any `join`/`unlink`, and undoing the rename restores the old name
and deletes the new one in the same step. The server leaves a `.last-rename` sidecar (no
`.json` extension, so invisible to the listing) in `routers.bak/`; a later snapshot clears
it, so it can never delete a file it did not create.

The `routers/` history is a stack bounded to 10 snapshots (issue #166). Each level lives in
`routers.bak/undo-<id>/` with its own `.meta` record (`kind`, `timestamp` and the directory
revision it restores) and, when the mutation was a rename, its own `.last-rename`; the flat
backup that older versions wrote straight into `routers.bak/` is read as the oldest level
and undone with the original single-step semantics, so upgrading never strands an existing
backup. The stack has no index file: it is derived by listing the directory, so a
half-written level costs at most one undo step and can never hide the rest. `GET /routers`
and every mutation return `undos` (how many undos remain), the **Undo** button pops one
level per press and the tab marker follows it; once the stack runs out the endpoint replies
`400`. The only case that pushes no level is the very first router created over an empty
`routers/` folder with no prior history: there is no earlier state to capture, so that
creation is not undoable.

The parser tolerates a leading UTF-8 BOM (`\uFEFF`). That is no small detail: `JSON.parse`
rejects it, and some Windows editors and tools add it silently. Without that tolerance, a
perfectly valid file was interpreted as corrupted and the panel replaced it with the
defaults on the next write.

When saving, loading or restoring, every model ID is normalized against the catalog: an ID
without a provider prefix (`qwen3.8-flash`) is persisted as its canonical
`<provider>/qwen3.8-flash` ID when **exactly one** catalog model carries it. An already
prefixed ID is never remapped onto another provider (that would change who bills you), and
an ambiguous or unknown ID is left verbatim. Loading heals in memory only: the file on disk
is not rewritten until the next save. With no catalog available, nothing changes.

> How to pin models persistently without opening the panel (`copilot config` cannot write those settings) is in [`docs/configuration.md`](docs/configuration.md).
> The routing profile behind `Auto` and how to inspect it is in [`docs/configuration.md`](docs/configuration.md).
> BYOK model detection by id shape and the group display labels (`providerLabels`) are in [`docs/configuration.md`](docs/configuration.md).
> Per-role and per-subagent `fallback` chains (projected as permission in `policyProse`, not as automatic retry) are in [`docs/configuration.md`](docs/configuration.md).
> Router failover (`fallbackOrder`, opt-in: a single retry on 5xx/timeout with a traceable `servedBy`, issues #838/#852; chain editing in the router editor UI since #858 and the `servedBy`/`fallbackUsed`/`attempts` trail visible in the routing tab since #877) is in [`docs/configuration.md`](docs/configuration.md).

## Loopback server security

The panel talks to an ephemeral HTTP server bound to `127.0.0.1` only. The full threat
model of the per-instance token (what it protects, what it does not, and how the renderer
handles it without exposing it) is documented in
[`docs/token-threat-model.md`](docs/token-threat-model.md) (ES/EN, issue #219).
Its protections:

- **Token-guarded POSTs**: writes to `routing.json`, the `routers/` files (one `.json` per
  router; there is no consolidated `routers.json`) and reset/undo only change anything if
  the request echoes the per-instance token (`X-Router-Token`) that the canvas HTML receives
  in `BOOT.routerToken`.
- **Scope of the optimistic-concurrency 412 (issue #182; cross-process locks for
  `routing.json` since #523/#534 and for `routers/` since #823)**: `routing.json` and `routers/` are protected against
  concurrent writes with different mechanisms. **`routing.json`**: every canvas window
  boots its own loopback server over the same artifacts directory, so serialising only
  within one process is not enough; since #523/#534 the full read-check-write window of
  the HTTP handlers runs inside `withRoutingLock`
  (`model-router/persistence/routing-lock.mjs`), an atomic cross-process lock file
  (exclusive-create `open(..., "wx")`) next to `routing.json`, with a live-PID probe, a
  stale-lock TTL and guaranteed release in a `finally` block (`release()` only unlinks a
  lock whose recorded PID is this process's — TOCTOU fix in #547). The 412 is therefore
  **reliable cross-process**: if another process saved first, the on-disk revision no
  longer matches and the conflict is detected deterministically (the message was
  hardened in #537, without the old "best-effort" caveat).   **`routers/`**: since #823 mutations serialise in two layers inside
  `withRoutersLock` (`model-router/persistence/routers-lock.mjs`): the in-process
  promise mutex (#167) and, on top of it, the same cross-process lock file as
  `routing.json` (`${ROUTERS_DIR}.lock`, exclusive-create `open(..., "wx")` with a
  live-PID probe, a stale-lock TTL and guaranteed release in a `finally` block),
  with a graceful fallback to the mutex when the lock cannot be created (e.g.
  permissions): a single warning is logged and the in-process serialisation
  continues. The 412 is therefore **reliable across processes**: two processes with
  the same `baseRevision` can never clobber — exactly one write lands, the loser
  waits for the lock, re-checks the revision at the commit point and gets 412
  (closing the race documented in #182; a real two-process spawn test lives in
  `model-router/test/routers-xlock.test.mjs`). The lock self-recovers when the
  recorded PID died or the TTL expired, so a crash never leaves `routers/` stuck;
  `reconcileRouters()` remains best-effort across processes for rename journals a
  different process left mid-operation.
- **`Cache-Control: no-store` on every dynamic GET/SSE response** (`/routing`, `/routers`,
  `/catalog`, `/data`, `/defaults`, `/events`, the HTML and the JSON errors): routing data
  never lands in webview or intermediary caches. The single deliberate exception:
  `/vendor/*` (static three.js, no sensitive data) stays cacheable for 24 h.
- GETs deliberately **do not** require a token: the HTML page itself — which is what
  contains the token — is served unauthenticated, so a token on GET would not raise the bar
  against a local process but would complicate the client. The one exception is `/events`,
  which has required it since #197 (next bullet), because what is protected there is not the
  confidentiality of a value but the 4 slots of the stream. For the remaining GETs the
  mitigation is `no-store` plus the transport defenses.
- **SSE stream authentication (issue #197; token transport moved to a header in
  #467)**: `/events` requires the per-instance token in the `Authorization: Bearer ...`
  header (it used to ride as a `?token=...` query param because `EventSource` cannot
  send custom headers; since #467 the client reads the stream with `fetch()` and can
  send the header) and validates it with the same constant-time comparison used for
  the `X-Router-Token` header on POSTs. The check is the first thing in the handler,
  **before** any slot accounting: a request with no header, a non-Bearer scheme, an
  empty one, or a wrong one gets a clean **403** (no-store, no CORS, not a
  `text/event-stream`, and its body never echoes what was sent) and **does not consume
  any of the 4 slots**. Before #197 any loopback process could park 4 idle streams and
  leave the canvas on a permanent 503, made worse by the ~60 s *backoff* introduced in
  #177. The renderer (`client-sse.mjs`) opens the stream with `fetch()` against plain
  `/events` (`sseUrl()` no longer builds the token into the URL) and keeps the
  `Authorization` header on *backoff* reconnects too. The token is never logged: the
  server log formatter (`formatErrorForLog` → `redactToken`) replaces `?token=...` and
  `&token=...` with `token=<redacted>` in the name, message and stack (the redaction
  stays for old logs and legacy probes), so a credentialed URL quoted by an error
  cannot end up in the machine-local log.
- **SSE stream hardening (issue #163, fixed in #177)**: `/events` allows at most **4
  concurrent connections** per server instance; further **authenticated** ones are refused
  with a clean **503** (no-store, no CORS, no credentials) while live clients keep receiving
  broadcasts (without a token the refusal is the earlier #197 **403**, before any slot
  counting). It used to answer **429** as a `text/event-stream` with a `retry: 30000` frame,
  but that was misleading: per the EventSource spec any status other than 200 is a **fatal**
  error (the source goes CLOSED, the body is never parsed and there is no automatic
  reconnect), so a rejected tab opened with a bare `new EventSource("/events")` (no token,
  no *backoff*) stayed **dead forever**. Now the server only signals "try again later" with
  the 503, and the backoff lives in the client (`client-sse.mjs`): exponential retries
  (1 s, 2 s, 4 s… capped at ~60 s) that reset after a successful open. On a normal connection
  the stream still opens with `retry: 3000` (a calm reconnect after a restart or proxy
  blip). Each stream sends a `: ping` heartbeat comment every ~20 s (ignored by SSE clients;
  keeps intermediaries alive and detects dead ones — a failing write frees the slot
  immediately). Cleanup is guaranteed on `req.on("close")`, response `error` and server
  close: the slot is released and the interval cancelled, with no socket or timer leaks.
- **Reconnect give-up and banner sync (issues #214/#236)**: the renderer gives up
  reconnecting after repeated rejections of stale tokens (issue #214), avoiding infinite
  loops of failed reconnections. When the server changes state and SSE streams become
  stale, the renderer syncs the status banner with the real DOM (issue #236), preventing
  duplicates or outdated text.
- **Cancelling the SSE backoff when the page closes (issue #194)**: the #177 backoff left a
  pending reconnect `setTimeout` (and its live stream — since #467 an open `fetch`, not an
  `EventSource`) behind when the panel closed. `connectEvents` now handles `pagehide` and `unload` to clear the pending timer and close
  the source, and flags the page as leaving so a late `onerror` cannot re-arm the backoff.
  Because `pagehide` also fires on bfcache entry, a `pageshow` with `persisted` reopens the
  stream so live updates are not lost. A minor leak, but an avoidable one.
- **Anti DNS-rebinding**: any `Host` that is not `127.0.0.1:<port>` is rejected. **No CORS**:
  no page from another origin can read responses. **CSP** with `frame-ancestors 'none'`: the
  canvas cannot be embedded by external pages.
- **Sanitized error contract (issues #108/#116/#120/#688)**: only curated `ClientError` messages
  reach the canvas — validation failures as 400, revision conflicts as 412 with
  `conflict: true` plus the current state. An unexpected failure during the save itself
  replies with a generic 500 ("Internal server error; check the extension log."
  carrying `code: "internal-error"`) while the detail goes **only** to the machine-local extension log via
  `logError`, never into the canvas JSON: absolute paths, errno codes and internal
  configuration never leak. Since issue #688 every code-tagged error ships **neutral
  wire text** and the canvas localizes it (ES/EN) via `errorCodeDetail`. Since issue
  #745 **every** error the server answers (including the `Host`/token guard 403s and
  the unknown-route and vendor 404s) carries a stable machine-readable `code` — e.g.
  `not-found`, `unexpected-host`, `invalid-router-token`, `vendor-not-bundled`, on top
  of the already-documented profile/import codes — so the renderer localizes text
  without parsing messages. That log is **truncated by default** to `Name: message` with
  absolute paths scrubbed (issue #144); set `MODEL_ROUTER_DEBUG_STACK=1` to restore the full
  stack in the local log (explicit opt-in, diagnostics only). Deliberate exception (issue
  #120): once `routing.json` is on disk, a failure in a *post-persist* step (pushing settings
  to the live session, or the SSE broadcast) is a real write, so the server does NOT answer
  500 — it returns **200 with the fresh revision** plus a bilingual `degradedWarning` (a
  stable code and a Spanish fallback the canvas renders in the UI language), and records the
  failure in the routing diagnostics.
- **Sliding-window rate limit (issue #751)**: every token-guarded POST carries an
  in-memory budget of **300 requests per minute per token** (or per client IP when no
  token is supplied). Exceeding it answers **429** with a `Retry-After` header (seconds
  until the oldest request in the window expires); the window resets by itself after
  60 s. Tune the budget with the `ROUTER_RATE_LIMIT_PER_MIN` env var (positive
  integer; invalid values fall back to the default). Memory-only, no new dependencies,
  and the token is never written to any log.
- **Per-route rate limiter (issue #801)**: the token-free GET surface (`/`, `/routing`,
  `/defaults`, `/routers`, `/routers/metrics`, `/catalog`, `/data` and the
  exports/`/failover/export`/`/routers/apply-preview`/`/routers/playground`) carries independent
  per-route budgets (120/min on state reads, 60/min on catalog and data, 30/min
  on exports, preview and playground), on the same
  60 s sliding window. Exceeding one route's budget answers **429** with `Retry-After`,
  `RateLimit-Limit` and `RateLimit-Remaining`; exhausting a route never throttles
  another (buckets isolated per route and client). The SSE `/events` stream (own slot
  cap), the cacheable `/vendor/*` assets and 404s stay ungated, and POSTs remain
  under the #751 token/IP budget. Memory-only, no new dependencies.

Test command note: run the suite with `npm test` (via `scripts/run-tests.mjs`, which injects `NODE_ENV=test`). Beyond
the unit tests, `npm run e2e` boots the **real** server on an ephemeral `127.0.0.1` port with
a temporary `COPILOT_HOME` and drives the flows end to end over HTTP; `npm run smoke` only
checks syntax, so the e2e run is the functional gate. Static analysis runs with
`npm run lint`, gated by a `lint` job in `.github/workflows/test.yml` (issue #199).

Since round 39, `npm test` also loads the
`scripts/lib/skip-summary-reporter.mjs` reporter (issue #978): at the end of the run
it prints a `SKIPPED TESTS (n)` block listing every skipped test with its declared
reason — every skip MUST carry a textual reason via `{ skip: 'reason' }` (convention
in [`docs/testing.md`](docs/testing.md), section 6). And since #977 the e2e suite
covers the curated 412/`ClientError` conflict flow and multi-step undo/redo chains
(detail in [`docs/e2e.md`](docs/e2e.md), section 6).

The client half of the loop runs with `npm run e2e:renderer` through the
`scripts/test-renderer-flows.mjs` wrapper: each flow is mounted against the real
loopback server, and every `model-router/test/renderer-flows/*.test.mjs` file is picked up
automatically, so adding a new flow never requires touching `package.json`.

> The *idle-only* per-request timeout semantics, the sanitized 408 body and the deliberate SSE exemption are in [`docs/server-internals.md`](docs/server-internals.md).
> How `server.mjs` was split into modules under `model-router/server/` (round 14) is in [`docs/server-internals.md`](docs/server-internals.md) and [`docs/architecture.md`](docs/architecture.md).

## Documentation

The README is a quickstart overview. The detail lives in modular documents under `docs/`, all bilingual (ES/EN) and maintained alongside the code:

| Document | Contents |
| --- | --- |
| `docs/architecture.md` | Index of the architecture after the round-14 module split (issue #306) with the full-pipeline mermaid diagram (issue #841); the thematic files live in `docs/architecture/` (issue #498): `routing.md`, `server.md`, `renderer.md`, `data-pipeline.md`. |
| `docs/branch-protection.md` | How the `main` branch protection rules are applied and verified. |
| `docs/golden-files.md` | The renderer golden pins: what they are, the CI gate and the guarded regeneration flow (issue #261). |
| `docs/token-threat-model.md` | Threat model of the per-instance loopback token, including the third-party data plane (issues #219/#338). |
| `docs/model-data.md` | Where benchmark, vendor, price and speed data come from, its credits, the weekly refresh and the integrity manifest (issue #337). |
| `docs/catalog-ui.md` | Session catalog behaviour: the vendor/price/benchmark cascade, the recommendation score, the vendor filter and the 3D tab (issue #337). |
| `docs/configuration.md` | Configuration deep dive: permanent pins without the extension, Auto, external providers and fallback chains (issue #337). |
| `docs/server-internals.md` | Server internals: per-request idle timeout (issue #278) and the round-14 module layout (issue #337). |
| `docs/sdk-contract.md` | Copilot SDK contract: which surfaces of `@github/copilot-sdk/extension` the contract tests pin and how CI fails on drift (issue #501). |
| `docs/repo-hygiene.md` | Repository hygiene: the branch cleanup policy and scripts (`scripts/prune-branches.mjs` and `scripts/cleanup-task-branches.mjs`) (issues #459 and #531). |
| `docs/testing.md` | Local test gates: commands, test seams, README figure checks, Node.js policy and timing budgets (issue #923, split from #337).
| `docs/ci.md` | What CI runs and its policies: coverage, release triggers, action pinning, audit, startup gate and YAML validation (issue #923, split from #337).
| `docs/e2e.md` | End-to-end suites and performance benches: renderer, hot-paths, cold start, bounded retry and request-path latency (issue #923, split from #337). |
| `docs/snapshot-weight-strategy.md` | The `models-enriched.json` weight decision: measured metrics, the heaviest fields and revisit triggers (issue #468). |
| `docs/theming.md` | How the canvas panel follows the VS Code theme: `--vscode-*` tokens in `styles-theme.mjs` and hot switching (issue #641). |
| `docs/troubleshooting.md` | Operations runbook: 412 lock conflicts, startup-perf-gate failures, npm audit retry in CI and SSE connection debugging (issue #573). |

## Notes

- The catalog is dynamic: if you add or remove models in the app, the panel reflects it on
  reload. You can also type an id by hand that does not appear, and it will be saved anyway.
- Pinning the subagent models is what stops `Auto` from escalating to premium: the `Auto`
  threshold is not configurable, but delegated work no longer passes through it.
- With `modelPolicy: "required"`, if the external provider is unavailable the subagent fails
  instead of falling back to a premium model. Switch to `"preferred"` if you would rather
  degrade than fail.
- The benchmark notes come from third parties and are **not** aligned with plan pricing: they
  serve to order models against each other, not to predict your bill. On Copilot models, the
  price shown is the reference API price, not what your subscription charges.
- `model-router/vendor/` carries three.js 0.180.0 bundled so the 3D tab works without
  network. The module build re-exports from `three.core.min.js`, so both files are needed,
  and they are served by the panel's own local server.
- `model-router/data/models-enriched.json` is the snapshot that gets committed. Do not add it
  to `.gitignore`: it is the fallback that makes the panel work right after installation.
- The four workflow defaults include the provider-qualified model IDs listed above;
  no provider credentials are stored in the repository. A custom provider display
  name is saved only on the local machine in `artifacts/routing.json`.
- **Round 21 — per-provider kill-switch** (issue #643): `MODEL_ROUTER_DISABLED_PROVIDERS`
  excludes providers from the catalog and pin suggestions for graceful degradation;
  details in [`docs/configuration.md`](docs/configuration.md).
- **Round 21 — single-flight** (issue #640): concurrent server calls are coalesced into
  a single upstream invocation (`model-router/single-flight.mjs`).
- **Round 21 — profile export/import** (issue #642): `GET /routers/export` and
  `POST /routers/import` with secret sanitization and **Undo**; documented in the
  **Configuration** section.
- **Round 21 — VS Code theme** (issue #641): the panel never hardcodes its palette and
  follows the `--vscode-*` tokens; full reference in [`docs/theming.md`](docs/theming.md).

## Runtime availability

| Capability | Copilot desktop app | Standalone Copilot CLI |
| --- | --- | --- |
| Canvas panel | ✅ | ❌ |
| Workflow `plan-then-execute` | ✅ | ✅, if the configured models are available |
| `onSessionStart` routing policy | ✅ | ✅ |
| `updateSubagentSettings` pins | ✅ | ✅ |

The desktop app and standalone CLI do not necessarily expose the same live model
catalog. A routing entry does not register a provider or make its models available:
the workflow uses the configured model ID and can fail before inference if the
runtime does not offer it. This session's `session.rpc.model.list()` returned only
GitHub Copilot models even though the app's provider settings contained the requested
provider/model records. The standalone CLI also rejected a requested model as
unavailable, so end-to-end inference through either runtime was not verified.

For standalone CLI BYOK, configure the provider and its models in
`~/.copilot/providers.json` (or set `COPILOT_PROVIDERS_CONFIG` to another config
file), then restart the CLI. Configure any provider-specific `COPILOT_PROVIDER_*`
settings required by your integration in the process environment. Keep credentials
private and never commit them. See
[Adding LLM models to GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models)
for the current provider configuration format.

The desktop app embeds the Copilot CLI, but the available providers can still vary
by session configuration. GitHub CLI (`gh`) does not choose the workflow models.

The workflow does not use `modelPolicy`: each `ctx.agent` call explicitly sets its
model, and `WorkflowAgentOptions` does not accept `modelPolicy`.

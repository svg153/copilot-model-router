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
| **Comparative** tab | Public benchmark ranking, quality/price chart, one recommendation per subagent type and **filters by vendor and by model**. |
| **3D** tab | Three-dimensional map of the 70 measured models (quality, price and speed) with a reference frame, grid and axis labels. It starts with only the models you can actually pick and has its own filters for estimates, models without price and vendor. It is only loaded when the tab is opened. |
| `plan-then-execute` workflow | Orchestrate decomposes the task and supplies targets; Plan creates a detailed plan; Execute works in parallel; Verify independently checks the results. |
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
  the save is rejected with a 412 instead of overwriting someone else's change. Mind the
  scope: write serialization is **per process** (a promise mutex, #167), so the 412 is
  exact between concurrent writes inside the same process, but **best-effort across
  different processes** — every canvas window boots its own loopback server over the same
  `routers/` directory, and two windows can interleave their check and their write without
  the conflict firing (documented limit in #182; see *Loopback server security*). The
  `baseRevision` that is sent is always the revision of `routers/`: applying a router,
  which only touches `routing.json`, does not change it.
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
  (issue #121).
- **`auto` switching + explicit decider**: if the router uses `switching: "auto"`, the
  *plan-then-execute* workflow queries a cheap model (the `execute` role) at every stage
  with a strict JSON decision prompt; the chosen route sets the model and the `effort` for
  that stage. If the decider does not return something parseable, the run falls back to the
  role's model without interrupting the workflow. There is also the **`router-decide`**
  workflow (registered as a tool) to ask a single decision to the active router or one
  given by name, without executing anything.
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

To add providers, open **Settings → Model providers → Add provider** in the GitHub
Copilot desktop app, save its endpoint and model, then select that model in the app's
model picker. For the standalone CLI, add provider and model entries to
`~/.copilot/providers.json` (or configure `COPILOT_PROVIDERS_CONFIG`) and restart the
CLI. The CLI configuration can contain plaintext credentials; keep it private and do
not commit or copy credentials into this extension. See the [Copilot app
guide](https://docs.github.com/en/copilot/how-tos/github-copilot-app/add-llm-models)
and [Copilot CLI guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-llm-models).

### Vendor, price and benchmark notes

The runtime does not always say who manufactures a model, and it publishes no quality
notes. Those values are resolved in a cascade, from most to least reliable:

1. **Runtime** — if the model carries its own vendor, that one is used.
2. **Public snapshot** (`model-router/data/models-enriched.json`) — matched by normalized
   id (`glm5.3-flash` → `glm53flash`), with `aliases` for alternative names.
3. **Family** — if the exact id is missing, it searches by prefix **only downwards**
   (`qwen3.6` → `qwen3.6-*`, never `qwen3.8-flash`) and only accepts the fields where
   **all** candidates agree, so no price is invented.
4. **Heuristic over the id** — last resort: `glm` → Z.ai, `mimo` → Xiaomi,
   `deepseek` → DeepSeek, `kimi`/`moonshot` → Moonshot AI, `hydrafusion` → Microsoft, etc.
   The matching is by **anchored segment prefix** (not substring) and lives in a single
   shared module, `model-router/vendor-hints.mjs`, used by both the runtime and the
   snapshot: `dolphin-7b` no longer confuses Microsoft with "phi", and `mai-code-2` does
   resolve to Microsoft.

Copilot models that are not public (`hydrafusion`, `hy4-flash`, `qwen3.6`, `gemma4`,
`mai-code-*`) appear in no open source. For them the snapshot includes **curated**
entries (`CURATED_OVERRIDES` in `scripts/build-data.mjs`) with their verified vendor; the
panel shows their origin as «snapshot (curado)». Curated entries only carry verifiable
data: benchmarks and prices are never invented, so their card still says «sin datos» for
the figures (apart from the family estimate already labelled as such), but with the
correct vendor.

### Where the benchmarks come from

`scripts/build-data.mjs` crosses three public, key-free sources and writes the snapshot:

```mermaid
flowchart LR
    A[Weekly GitHub Action<br/>refresh-data.yml] -->|fetch| B[public sources:<br/>models.dev · chinese-llm-benchmark · showdown]
    B -->|scripts/build-data.mjs| C[models-enriched.json<br/>~213 KB, shipped in the extension]
    C -->|match by normalized id| D[runtime enrichment<br/>enrichment.mjs]
    D --> E[Catalog tab:<br/>"Data origin" column]
    D --> F[Comparative / 3D:<br/>benchmark notes and estimates]
    G[Heuristics in vendor-hints.mjs] -.last resort.-> D
```

| Source | Contributes |
| --- | --- |
| [`anomalyco/models.dev`](https://github.com/anomalyco/models.dev) | Vendor, family, context, capabilities and API price. Filtered down to the creating providers; the exact count of unique ids is recorded in `meta.counts`. |
| [`jeinlee1991/chinese-llm-benchmark`](https://github.com/jeinlee1991/chinese-llm-benchmark) | Real notes on reasoning, code, agents, `TAU` and `Terminal-Bench`. This is the quality source. |
| [`verseles/showdown`](https://github.com/verseles/showdown) | Output speed and time-to-first-token. Used as a cross-check and to fill in families. |

<!-- model-counts:start -->
Generated by `scripts/check-readme-i18n.mjs --write-en` from `meta.counts`.

Result: **279 models, 279 with vendor, 240 with price, 70 with benchmarks and 57 with speed**.
<!-- model-counts:end -->

The snapshot weighs ~190 KB and ships inside the extension, so the panel works without
network; if the file is older than a week, the most recent one is downloaded and cached in
`artifacts/`.

> There is no public, key-free API that returns quality scores: LMArena answers 403,
> Artificial Analysis 401 and the HuggingFace dataset is restricted. That is why the
> ranking is built from a maintained GitHub repository instead of being queried live.

Model metadata is never invented at runtime. A weekly GitHub Action refreshes
`models-enriched.json` from three public sources (models.dev for vendor/price,
chinese-llm-benchmark for quality notes, showdown for speed); the runtime enriches each
catalog model by normalized-id lookup, falls back to same-family estimates, and only as a
last resort infers the vendor from the id itself (`vendor-hints.mjs`, anchored segment
prefix matching). The Catalog tab shows exactly which origin supplied each value in the
**Data origin** column, and estimated benchmark notes are always flagged as such.

### Data sources and credits

None of this data is ours: all the credit belongs to the projects that publish it. They
are listed here so it is clear where each figure comes from and under what conditions it
is used.

| Origin | What is used | License | Link |
| --- | --- | --- | --- |
| **anomalyco/models.dev** (formerly `sst/models.dev`) | Vendor, prices, context, capabilities and open weights | **MIT** | <https://github.com/anomalyco/models.dev> |
| **jeinlee1991/chinese-llm-benchmark** | Every benchmark note | **No declared license** | <https://github.com/jeinlee1991/chinese-llm-benchmark> |
| **verseles/showdown** | Output speed and time-to-first-token | **AGPL-3.0** | <https://github.com/verseles/showdown> |
| **three.js** | Rendering of the 3D tab (bundled, works offline) | **MIT** | <https://github.com/mrdoob/three.js> |

Two licensing nuances worth keeping in mind:

- **`verseles/showdown` is AGPL-3.0.** From it only **numeric values** of speed and
  latency are extracted — no code is copied and its library is not linked — but the
  license is declared and the origin credited. If you prefer not to depend on an AGPL
  source, dropping it only costs the 3D speed axis and the *Speed* column of the table.
- **`jeinlee1991/chinese-llm-benchmark` declares no license.** It is a public
  research repository with already published scores; only those numbers are reproduced,
  without copying its code or its text. If the project publishes a license later on, it
  should be reviewed.

The script that performs the join (`scripts/build-data.mjs`) records the three URLs in
the snapshot's `meta.sources`, and the panel's **Guide** tab shows them with direct links.

The two GitHub sources are **pinned to a commit SHA** in `SOURCE_URLS`, so a rebuild
downloads identical bytes and reproduces the `manifest.json` hashes; `models.dev` is a
versioned API and does not support pinning. To update a pin: look at the HEAD of the
source repository (`gh api repos/<owner>/<repo>/commits/main --jq .sha`), replace the SHA
in `SOURCE_URLS`, regenerate (`node scripts/build-data.mjs`) and commit the snapshot
together with the new pin.

#### Legal basis for the reuse

This snapshot is a **derived compilation with its own structure**, not a copy of any
project. Specifically:

- **Only numeric facts are extracted** (prices, context sizes, scores, speeds). Data and
  figures are not subject to copyright.
- **No code, text, table design, or the selection and ordering criteria** of any source
  are copied. Those elements — the only protectable ones — stay out.
- **No original file is redistributed.** They are downloaded at build time and discarded;
  what is published are individual values reorganized.
- **Each source keeps all of its rights**, with visible attribution in the table above,
  in the Guide tab and inside the JSON itself.

The provenance **travels with the data**: `meta.licenses` stores, for each origin, the
repository, the license, the link and **exactly what was taken**; `meta.notice` summarizes
the reasoning above. So even if someone copies just the `.json` file, the license and the
origin go with it.

**Immediate withdrawal.** If any source asks that its data stop being used, it is enough
to delete its entry from `SOURCE_URLS` in `scripts/build-data.mjs` and run the script
again, and the values disappear from the snapshot; the panel keeps working with the rest.
It is a one-line change.

> None of this is legal advice: it is the justification for why this project uses public
> data the way it does. If the panel were to be commercialized, a professional review is
> advisable.

#### The `~` tilde in the notes

When the benchmark did not measure **that** exact model but did measure variants of its
own family, the panel computes the **per-metric median** of those variants and marks it
with `~`:

- `deepseek-v4-flash` → estimated from `deepseek-v4-flash-0424`.
- `qwen3.6` → median of the four measured `qwen3.6-*` variants.

The family search goes **only downwards** (`qwen3.6-*` yes, `qwen3.8-flash` no), so it
does not drag an entire product line, and it is always presented as an estimate, never as
a direct measurement. Without this rule, a model with a known vendor and price but no
exact note was left with no quality reference at all.

#### Models with no public price

18 of the 70 measured models publish no rate. They cannot be placed on a price axis, so
instead of piling them at the expensive end — which made them look like the priciest ones
— the 3D map draws them **hollow, in a separate lane** off the X axis, and the table
leaves their cost as `—`.

### How the recommendation is computed

Each role (`explore`, `task`, `code-review`, `research`, `security-review`) has its own
benchmarks and its own weights. Quality is normalized **per benchmark** against the 70
models of the public ranking, so 100 is the best measured and 0 the worst, and a model is
only compared with others that report the same metric. Cost enters as a plan price
category (or as API price for your own-key models) and speed as tokens per second.

A model without benchmarks gets **no** advantage: it is assigned the average of the
measured ones, and the card says so. Without that, any cheap model with no data won every
recommendation simply because nothing penalized it.

### Automatic refresh

`.github/workflows/refresh-data.yml` regenerates the snapshot on Mondays at 05:17 UTC,
whenever `scripts/build-data.mjs` changes, and manually via *Run workflow*. **It never
pushes directly to `main`**: if the result differs, the run verifies the snapshot with
`--verify` and opens (or updates) the `chore/refresh-model-data` PR with the regenerated
JSON and its manifest, which is merged after review. If the result is identical, nothing
is opened. Because the script preserves `generatedAt` when nothing else changes, two
consecutive runs produce a byte-identical file.

```bash
node scripts/build-data.mjs   # regenerate locally
```

### Third-party data integrity

Every run of `scripts/build-data.mjs` writes `model-router/data/manifest.json` with the
SHA-256 of the generated snapshot, of the vendored `.js` files
(`model-router/vendor/`) and of each models.dev, showdown and jeinlee1991 download. To
check locally that what is committed matches byte for byte what was generated:

```bash
node scripts/build-data.mjs --verify   # 0 = all OK, 1 = altered artifacts, 2 = manifest missing
```

scripts/apply-branch-protection.mjs guards main and release branches against the
merge of commits that modify critical paths (routing.json, data/, manifest.json)
without going through the enrichment flow and integrity verification. The script reads the
remote HEAD of the target branch, lists the unmerged commits that touched those paths,
and rejects them unless they include a Signed-off-by line with the registered email.

Since issue #218 the loader also verifies the snapshot at runtime: `SNAPSHOT_URL` points
at the mutable `main` branch, so `enrichment.mjs` first downloads
`model-router/data/manifest.json` and only accepts the remote copy if its SHA-256 matches
the one declared by the manifest (the same one regenerated by `refresh-data.yml` in the
reviewed PR). Since issue #234 both files are fetched in parallel (`Promise.allSettled`)
with an 8 s timeout per request and a shared 10 s deadline for the pair, instead of the
~16 s sequential cost they used to incur. That shared deadline deliberately uses a ref'd
timer (issue #247, documented in issue #260): if a fetch hangs it can delay process exit
by up to 10 s, because while the pair is in flight there genuinely is work to wait for;
the timer is cleared as soon as both requests settle, so normal callers see no delay.
On a mismatch, an 8 s timeout, or any network error, the remote copy is
discarded and the local cached copy is used. There is no static SHA pinned in the code —
that would make every refresh obsolete —: the reference is always the manifest served by
the refresh flow itself. `loadEnrichment` exposes the outcome in `integrity`
(`"verified"`, `"fallback"` or `null`). The manifest still additionally serves to audit
the origin of the content.

The manifest SHA can be used as a cache key (issue #241): every time the SHA changes, the
cache is invalidated automatically, preventing stale data from being served when the
snapshot is regenerated.

Since issue #277, alongside `manifest.json` the repo commits `model-router/data/manifest.pin.json`,
a tiny file (`{ schema, algorithm, target, sha256 }`) holding the SHA-256 of the manifest itself. It
breaks the snapshot+manifest *tofu* pair: because `enrichment.mjs` validates the remote copy against a
digest that arrives over the mutable channel (`main`), whoever controls that channel could rewrite both
halves of the check. The pin is a reference that does not travel over that channel: the loader requires
the downloaded manifest to hash to the pin value *before* accepting its snapshot digest. `scripts/build-data.mjs`
regenerates the manifest and the pin together in the same reviewed PR opened by `refresh-data.yml` (weekly
cycle, `cron: 17 5 * * 1`), so the pin is deterministic from the manifest bytes and carries no timestamp of
its own: a run with no upstream change writes zero lines of diff, exactly like the manifest.
`node scripts/build-data.mjs --verify` additionally checks that the pin and the manifest agree; if they
disagree, the verify fails and the runtime would reject every legitimate fetch.

So that drift does not stay invisible between releases, `.github/workflows/integrity-schedule.yml` runs
the `scripts/check-release-integrity.mjs` **daily** (`cron: 37 6 * * *`) without `--scope-to` against `main`,
with the full history and all tags. It emits one `::error::` annotation per anomaly found (orphan tags, tags
moved onto the wrong tree, a bump commit missing its tag or its CHANGELOG section) so the findings surface in
the Actions UI, not only in the raw log. It is read-only: it never writes, commits, pushes, or opens a PR. Its
purpose is to restore visibility of `release.yml`'s *post-push* gate, which since #270 is scoped to the version
each run bumped and therefore no longer turns red on external drift on its own.

Since issue #292 that degradation is no longer silent. Every rejection in
`fetchVerifiedSnapshot` (the whole pair failing, an unreadable manifest, a manifest with no
digest, a pin mismatch, a digest mismatch, a snapshot with no models) writes **one single**
`console.warn` line naming the specific cause:

```
[model-router] Falling back to existing catalog (snapshot digest did not match the manifest)
```

The reason is also kept on the loader result (`fallbackReason`) and offered to the host
through the optional `onFallback` hook, which the extension mirrors into the session log at
`warning` level. `loadEnrichment` additionally reports `snapshotInfo`, describing the copy
actually being served: `source`, `integrity`, `fallbackReason`, `sha256` (the digest of the
bytes in use), `bytes`, `generatedAt`, `ageMs`, `ttlMs` and `expired`. `/catalog` returns it
in the body as `catalog.snapshot`, next to the usual `no-store` headers, so a client can
check integrity and age without inferring them. The happy path logs nothing and its
behavior is unchanged.

### Vendor filter and model selection

The **Comparative** tab has a filter bar that affects the six recommendation cards, the
chart, the table and the 3D legend:

| Control | Effect |
| --- | --- |
| **Vendor** | Keeps only that vendor's models. It answers the question *"with what I already pay for, what suits me best for each task?"*. |
| **Models** | Pressing a model removes it from the list; the first click seeds the selection with everything visible, so **you uncheck what you do not want** instead of ending up with a single one. |
| **None** | Empties the selection and the cards are left without a recommendation. |
| **Only my models** | **On by default.** Affects the **table and the 3D map**: both start showing only the models that match your catalog, so you do not lose yours among the 88 of the public ranking. Turning it off shows them all, as a reference. |
| **Clear filters** | Returns to the 37 models of the catalog and re-enables *Only my models* and the three 3D map filters. |

When a filter is active, a notice appears over the routing panel, so a filtered
recommendation is not confused with the global one. Quality notes keep being normalized
against the 70 models of the public ranking: the filter changes **which** models compete,
not the scale.

### The 3D tab

Each measured model is a sphere: **X** is price on a logarithmic scale, **Y** the overall
score and **Z** the speed in tokens per second. Colour is the vendor, size is the overall
score, and spheres with a **halo** are the models listed by this session's runtime RPC.
The halo does not verify credentials nor guarantee that an inference will work. Models
excluded by the filter above are dimmed.

The map **starts showing only the models you can actually pick**, just like the table: 23
spheres out of the 87 possible. To see the full public field, turn off
**Only my models**. It also has three filters of its own:

| Control | Effect |
| --- | --- |
| **Only my models** | The same switch as in the table. When on, the map is limited to the models of your catalog. |
| **With estimates (~)** | Includes or excludes the spheres whose score is a family estimate rather than a direct measurement. |
| **With hollow (price-less) spheres** | Includes or excludes the hollow spheres of the price-less lane. |
| **Vendor (legend)** | Each colour in the legend is a button. The first click isolates that vendor — leaving the others out — and the **All vendors** button that then appears undoes it. |

The status line summarizes what you are looking at: how many spheres there are, how many
carry a halo, how many are dimmed by the filter above and how many sit in the price-less
lane.

So that rotating the scene never leaves you without references, the map carries a fixed
**reference frame**: a box wrapping the data, a floor grid, three axis arrows and nine
labels that always face the camera with the value of each end. **Recenter** returns to the
initial view and **Rotate only** spins automatically.

Models **with no public price** are drawn **hollow** (edges only, semi-transparent) in a
separate dashed lane, labelled *sin precio público*, off the X axis. Previously they piled
up at the right end and looked like the most expensive ones in the chart. The status line
reports how many there are.

## Installation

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

Every merge to `main` that touches `model-router/` automatically publishes a `vX.Y.Z`
release (workflow `release.yml`): it bumps the version in `package.json`, tags the commit
and attaches a zip with `model-router/`, `install.ps1` and `package.json`. To install that
exact version:

```powershell
$tag = "v1.0.1"  # replace with the version you want to install
gh release download $tag --repo svg153/copilot-model-router --pattern "*.zip"
Expand-Archive "model-router-$tag.zip" -DestinationPath release
cd release
./install.ps1
```

`--repo` makes the download independent of the working directory: it works outside a clone
and never resolves the wrong repository.

The full version history lives in [`CHANGELOG.md`](CHANGELOG.md), kept in sync
automatically: after every release, `release.yml` prepends the new section and commits it
to `main` with a `[skip ci]` message so CI is not retriggered.

If a step after the bump fails, the same workflow rolls the whole release back: it deletes
the tag and release and **reverts the bump commit with `git revert`** — never by rewriting
`main`'s history — so no drift is left between `package.json`, the tags and CHANGELOG
(issue #211).

The workflows and the release integrity gate are owned via
[`.github/CODEOWNERS`](.github/CODEOWNERS) (`@svg153`). The recommended branch protection
procedure that turns that ownership into a real gate (require a CODEOWNER review for
`.github/workflows/*` and `scripts/check-release-integrity.mjs`) lives in
[`docs/branch-protection.md`](docs/branch-protection.md).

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
The routing regression tests run with `npm test`, which delegates to
`node --test model-router/test/` (the whole directory; see `package.json`).
Static analysis runs with `npm run lint` (`eslint . --max-warnings 0`, issue #199):
a correction-only rule set — the JavaScript recommended rules minus formatting,
enumerated in `eslint.config.mjs` — over the repo's own `.mjs`/`.js`, with
`node_modules/`, `model-router/data/`, `model-router/vendor/`, the generated
`__golden__/` pins and the renderer fixtures excluded. A `lint` job in
`.github/workflows/test.yml` gates every PR with it. There is deliberately no
formatter: `npm run lint` never complains about style.
After an intentional, reviewed renderer change, regenerate the pinned golden
HTML with `npm run goldens:update -- --yes` (`scripts/update-goldens.mjs`,
issue #261). Each `renderer/client-*.mjs` module gets its own
`__golden__/client-*.js` pin, and the suite fails if a client module is added
without one or if `update-goldens.mjs` stops regenerating it. Rewriting a golden
is always a deliberate act: without `--yes` (or `UPDATE_GOLDENS=1`) the script
exits 1 and writes nothing, `npm run goldens:check` only reports drift, and
`.github/workflows/test.yml` runs that check — so a plain `npm test` still fails
on drift instead of healing it. `npm run regen-golden` survives only as a
deprecated alias that forwards to the same guarded script. The full golden-file
workflow — commands, the CI gate and the regeneration steps — lives in
`docs/golden-files.md`.

Beyond the unit suite, `npm run e2e` boots the **real** loopback server on an
ephemeral `127.0.0.1` port with a throwaway `COPILOT_HOME` and drives the full
flows over HTTP: router save, config save, router apply (model pins), undo, the
412 optimistic-concurrency conflict, the 400 ClientError contract, the token
guard (`403` without `X-Router-Token`, and — since #197 — `403` on `GET /events?token=`
whose anonymous requests also never consume an SSE slot), a sanitized `GET /catalog`, and the
canvas HTML (`BOOT.routerToken` plus all eight `client-*.mjs` modules embedded).
It prints `ok N/N` and exits non-zero on any failure, never touches your real
files, and never logs the token. Teardown is best-effort: closing the server and
removing the temp home retry, then warn — a locked directory (Windows `EBUSY`)
can no longer turn a passing run red. `node scripts/smoke.mjs` (`npm run smoke`)
is only a syntax check — this e2e run is the functional gate.

`npm run e2e:renderer` adds the client half of the loop: `CLIENT_ROUTERS` is
mounted in a `vm` sandbox (the same globals the canvas provides) and driven
against the same real loopback server. Ten flows: undo without a prior
snapshot (400 + server reason), saving a new router (list and revision
resync, `originalName` omitted), rename via save (`originalName` sent and the
old router file retired, #146), undo of that rename, the undo marker following the
snapshot stack until it runs out (#166), delete, a 412 delete that
adopts the server's conflict payload, apply (role pins updated, `routersRevision`
untouched per #102), a degraded apply (200 + warning shown as `warn`, #120), and
apply with unsaved changes opening the confirmation modal (#119). Six more mount
`CLIENT_CORE` + `CLIENT_ACTIONS` (#165): saving config (state, revision, disk and
the undo bar in sync), a 412 on save that adopts the server payload and lets the
conflict modal discard local changes, the UI-language toggle (`UI_LANG`,
`mr-lang`, translated dynamic text), reset-to-defaults (review modal, write only
on confirm, `baseRevision` protected per #102), catalog/data refresh (fallback vs
live), and a degraded save followed by an English undo (#120 + #142).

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

### Permanent pinning without the extension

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

### Auto

`Auto` has no configurable threshold, but it does have a routing profile:

```powershell
copilot config autoTier efficiency
```

`efficiency` makes `Auto` prefer cheap models instead of escalating.

### Another provider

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

### Fallback chains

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
- **Scope of the optimistic-concurrency 412 (issue #182)**: mutations of `routing.json` and
  `routers/` are serialized by a promise mutex **within each server process** (#167): two
  concurrent writes with the same `baseRevision` in one process can never clobber — exactly
  one lands, the rest get 412. There is **no cross-process lock file**: every open canvas
  instance boots its own loopback server over the same artifacts directory, so two separate
  processes can both pass the revision check inside the read-then-write window and the
  second can silently overwrite the first. Cross-process protection is best-effort (a write
  already on disk when the revision is read is detected; one that lands just after the check
  is not). This is documented rather than locked with a file because no two-process test
  demonstrates a reproducible clobber, and a stale lock (a process killed before cleanup)
  would add a worse failure mode than the narrow race it would close. The same scope applies
  to `reconcileRouters()`, which settles rename journals another process wrote mid-operation.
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
- **SSE stream authentication (issue #197)**: `/events` requires the per-instance token as a
  `?token=...` query param (`EventSource` cannot send custom headers) and validates it with
  the same constant-time comparison used for the `X-Router-Token` header on POSTs. The check
  is the first thing in the handler, **before** any slot accounting: a request with no
  token, an empty one, or a wrong one gets a clean **403** (no-store, no CORS, not a
  `text/event-stream`, and its body never echoes what was sent) and **does not consume any
  of the 4 slots**. Before #197 any loopback process could park 4 idle streams and leave the
  canvas on a permanent 503, made worse by the ~60 s *backoff* introduced in #177. The
  renderer (`client-actions.mjs`) builds the URL with `sseUrl()`, i.e.
  `/events?token=<BOOT.routerToken>`, and keeps it on *backoff* reconnects too. The token is
  never logged: the server log formatter (`formatErrorForLog` → `redactToken`) replaces
  `?token=...` and `&token=...` with `token=<redacted>` in the name, message and stack, so a
  credentialed URL quoted by an error cannot end up in the machine-local log.
- **SSE stream hardening (issue #163, fixed in #177)**: `/events` allows at most **4
  concurrent connections** per server instance; further **authenticated** ones are refused
  with a clean **503** (no-store, no CORS, no credentials) while live clients keep receiving
  broadcasts (without a token the refusal is the earlier #197 **403**, before any slot
  counting). It used to answer **429** as a `text/event-stream` with a `retry: 30000` frame,
  but that was misleading: per the EventSource spec any status other than 200 is a **fatal**
  error (the source goes CLOSED, the body is never parsed and there is no automatic
  reconnect), so a rejected tab opened with a bare `new EventSource("/events")` (no token,
  no *backoff*) stayed **dead forever**. Now the server only signals "try again later" with
  the 503, and the backoff lives in the client (`client-actions.mjs`): exponential retries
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
  pending reconnect `setTimeout` (and its live `EventSource`) behind when the panel closed.
  `connectEvents` now handles `pagehide` and `unload` to clear the pending timer and close
  the source, and flags the page as leaving so a late `onerror` cannot re-arm the backoff.
  Because `pagehide` also fires on bfcache entry, a `pageshow` with `persisted` reopens the
  stream so live updates are not lost. A minor leak, but an avoidable one.
- **Anti DNS-rebinding**: any `Host` that is not `127.0.0.1:<port>` is rejected. **No CORS**:
  no page from another origin can read responses. **CSP** with `frame-ancestors 'none'`: the
  canvas cannot be embedded by external pages.
- **Sanitized error contract (issues #108/#116/#120)**: only curated `ClientError` messages
  reach the canvas — validation failures as 400, revision conflicts as 412 with
  `conflict: true` plus the current state. An unexpected failure during the save itself
  replies with a generic 500 ("Error interno del servidor. Revisa el registro de la
  extensión.") while the detail goes **only** to the machine-local extension log via
  `logError`, never into the canvas JSON: absolute paths, errno codes and internal
  configuration never leak. That log is **truncated by default** to `Name: message` with
  absolute paths scrubbed (issue #144); set `MODEL_ROUTER_DEBUG_STACK=1` to restore the full
  stack in the local log (explicit opt-in, diagnostics only). Deliberate exception (issue
  #120): once `routing.json` is on disk, a failure in a *post-persist* step (pushing settings
  to the live session, or the SSE broadcast) is a real write, so the server does NOT answer
  500 — it returns **200 with the fresh revision** plus a bilingual `degradedWarning` (a
  stable code and a Spanish fallback the canvas renders in the UI language), and records the
  failure in the routing diagnostics.

Test command note: run the suite with `npm test` (`node --test model-router/test/`). Beyond
the unit tests, `npm run e2e` boots the **real** server on an ephemeral `127.0.0.1` port with
a temporary `COPILOT_HOME` and drives the flows end to end over HTTP; `npm run smoke` only
checks syntax, so the e2e run is the functional gate. Static analysis runs with
`npm run lint`, gated by a `lint` job in `.github/workflows/test.yml` (issue #199).

### Per-request timeout and slow-client defense (issue #278)

The loopback server applies a per-request timeout so a stalled client cannot hold a connection
open indefinitely. The semantics are **idle-only**: the timer re-arms on every chunk that arrives on
the socket (`req.setTimeout`), so it measures "time without movement", not the total request duration.
On expiry it answers **408** with a sanitized JSON body (`{ "error": "..." }`, no path, no timer
internals) and `Cache-Control: no-store`, then destroys the socket. Default threshold: 30 s of inactivity.

- **SSE connections (`/events`) are deliberately exempt**: the server keeps
  `server.requestTimeout = 0` (Node's native timeout disabled) and the handler does not arm the idle
  timer for `text/event-stream` responses, since a live stream is idle by design between heartbeats and a
  timeout would sever it. The stream is protected instead by its own rules: the 4-slot cap, the ~20 s
  `: ping` heartbeat and release on `close`/`error`.
- `headersTimeoutMs` (60 s) and `keepAliveTimeoutMs` (5 s) additionally cover the connection phases that
  run before a request handler exists (slow headers, idle keep-alive).
- **What the client should do**: treat the 408 as recoverable and retry. A stalled request is not a data
  failure; the body is a generic JSON, not a route-dependent internal detail.

ES: timeout por solicitud y defensa anti *slow-client* (issue #278). El servidor loopback aplica un timeout
por petición con semántica de solo inactividad (*idle-only*): el temporizador se rearma con cada bloque de
bytes que entra por el socket, de modo que mide tiempo sin movimiento, no la duración total. Al vencer responde
408 con un cuerpo JSON saneado y `Cache-Control: no-store` y destruye el socket. Las conexiones SSE quedan exentas
a propósito (`server.requestTimeout = 0`); el cliente debe tratar el 408 como recuperable y reintentar.

### Modular server architecture (round 14)

Round 14 split the monolithic `server.mjs` handler (~781 lines) into focused
modules under `model-router/server/`, wired by the `model-router/server.mjs` entry
point (`startServer(deps)`), which mints the per-instance token, arms the
connection limits, runs the startup `reconcile()` and listens on an ephemeral
`127.0.0.1` port. The dependency graph (an arrow means "imports") is acyclic:

```mermaid
graph TD
    SRV["server.mjs — entry: token, limits, listen"] --> RT["server/routes.mjs — GET/POST dispatcher"]
    SRV --> SSE["server/sse.mjs — broadcast + /events"]
    SRV --> PERS["server/persistence.mjs — post-persist degradation"]
    SRV --> HTTP["server/http.mjs — HTTP primitives + sanitization"]
    RT --> SSE
    RT --> HTTP
    PERS --> SSE
    SSE --> HTTP
```

Module responsibilities:

- **`routes.mjs` — HTTP handlers**: `createRequestHandler(ctx)` returns the
  `handle(req, res)` that applies the transport guards (`Host` → 403, POST token →
  403, idle timer → 408) and dispatches every endpoint; it delegates `GET /events`
  to `sse.mjs`.
- **`sse.mjs` — Server-Sent Events**: `broadcastRouting` pushes the `event: routing`
  frame to live clients; `connect` opens `/events` with a token gate (403), slot
  admission (503, max 4) and a ~20 s `: ping` heartbeat.
- **`persistence.mjs` — routing.json post-persist I/O**: `notifyAfterPersist` runs
  the settings push and the broadcast after `routing.json` is written; a failure
  degrades to a 200 with `warning`/`warningCode` instead of a 500 (issue #120).
- **`http.mjs` — shared primitives**: `sendJson` (always `no-store`), `tokenMatches`
  (constant-time compare), `readBody` (256 KiB cap) and the error sanitizers
  (`formatErrorForLog`, `redactToken`, `scrubPaths`).

Import layering: `http.mjs` depends on no other `server/*` module; `sse.mjs` and
`persistence.mjs` sit on top of it; `routes.mjs` composes them; `server.mjs` wires
everything (**http → sse/persistence → routes → server**). The full server
contract (endpoints, status codes, `no-store`, `ClientError` and troubleshooting)
lives in [`docs/architecture.md`](docs/architecture.md).

ES: en la ronda 14 el manejador monolítico de `server.mjs` (~781 líneas) se dividió
en módulos bajo `model-router/server/` conectados por el punto de entrada
`model-router/server.mjs`: `routes.mjs` (manejadores y despacho HTTP, aplica `Host`
403 / token 403 / inactividad 408), `sse.mjs` (Server-Sent Events: `broadcastRouting`
y `connect` con guardián de token 403 y admisión por plazas 503), `persistence.mjs`
(I/O post-persistencia de `routing.json`, degrada a 200 con `warning`) y `http.mjs`
(primitivas y saneo). El estrato es acíclico (**http → sse/persistence → routes →
server**) y el contrato completo está en [`docs/architecture.md`](docs/architecture.md).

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

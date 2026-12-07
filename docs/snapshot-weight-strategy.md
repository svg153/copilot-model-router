# Snapshot weight strategy / Estrategia de peso del snapshot

> Bilingual reference (ES/EN) for issue #468: the decision record for how much
> repository weight `model-router/data/models-enriched.json` (~170 KB, versioned
> and refreshed by CI) is allowed to carry, which fields cost the most bytes and
> why, and under what triggers the decision gets revisited.
>
> Referencia bilingüe (ES/EN) de la issue #468: registro de decisión sobre cuánto
> peso de repositorio puede acumular `model-router/data/models-enriched.json`
> (~170 KB, versionado y refrescado por CI), qué campos cuestan más bytes y por
> qué, y con qué disparadores se revisa la decisión.

**Decision (2026-12-07): status quo documentado.** The snapshot stays committed
as a plain JSON file, with the guardrails in section 6. No Git LFS, no removal
of the bundled copy.

**Decisión (2026-12-07): status quo documentado.** El snapshot se mantiene como
fichero JSON plano commiteado, con las salvaguardas de la sección 6. Sin Git LFS,
sin eliminar la copia empaquetada.

---

## 1. How the file is used / Cómo se usa el fichero

`model-router/data/models-enriched.json` is the public-metadata snapshot built
by `scripts/build-data.mjs` from three key-free sources and refreshed by the
`refresh-data.yml` weekly Action (see `docs/model-data.md`). The runtime
(`model-router/enrichment.mjs`) resolves it in a fixed order, so a fresh machine
with no network still gets a full catalog panel:

1. a downloaded copy cached in `artifacts/` (freshest, TTL-bounded, verified
   against the SHA-256 manifest pinned in `manifest.pin.json`, issues #218/#277);
2. **the committed snapshot next to `enrichment.mjs`** — this is the copy that
   makes the file versioned; it is always present and works offline;
3. heuristics on the model id (`vendor-hints.mjs`) for models newer than the
   snapshot.

Other consumers:

- `scripts/validate-snapshot.mjs` (issue #400): field-level schema gate, run in
  `refresh-data.yml` before the refresh PR opens and in CI afterwards.
- `scripts/check-readme.mjs` (#76): reads only `meta.counts` to regenerate the
  README figures; the rest of the file is irrelevant to it.
- `scripts/build-data.mjs --verify`: re-hashes the file against
  `manifest.json` / `manifest.pin.json`.
- Tests: `validate-snapshot.test.mjs` asserts the shipped file passes the
  schema; `build-data.test.mjs` exercises the manifest keys.

`el snapshot se resuelve en runtime en tres niveles` — the committed copy is
fallback #2 and the offline guarantee: sin ella, una máquina nueva sin red se
queda sin vendor, precio ni benchmarks hasta que la descarga verificada tenga
éxito.

---

## 2. Measured weight / Peso medido

All figures measured on `main` at `bc32bbf` on 2026-12-07 (v1.0.148).

Cifras medidas en `main` en `bc32bbf` el 2026-12-07 (v1.0.148).

### 2.1 Current file / Fichero actual

| Metric / Métrica | Value / Valor |
| --- | --- |
| File size / Tamaño del fichero | 173,681 B (169.6 KiB) |
| Model entries / Entradas de modelo | 279 |
| `models` object / Objeto `models` | 169,568 B (97.6 % of the file) |
| `meta` (schema, timestamp, sources, licenses, counts) | 2,093 B |
| `aliases` | 1,989 B |

### 2.2 Git history / Historial de git

| Metric / Métrica | Value / Valor |
| --- | --- |
| Commits touching the file since 2026-10-14 (~8 weeks) | 23 |
| Unique blob versions / Versiones de blob únicas | 23 |
| Raw blob bytes (sum of versions) / Bytes de blob sin comprimir | 4,408,514 B (4.21 MiB) |
| Delta-compressed pack of all 23 versions | **75,788 B (74 KB)** |

Git's delta compression is extremely effective here: consecutive refreshes
change a small fraction of the JSON, so the entire ~8-week history of the file
costs less in the pack than the current file itself (74 KB vs 170 KB). The
"169 KB versionado" worry does not compound the way a binary asset would.

La compresión delta de git es aquí muy eficaz: cada refresco cambia una pequeña
fracción del JSON, así que todo el historial de ~8 semanas del fichero cuesta en
el pack menos que el fichero actual (74 KB frente a 170 KB).

### 2.3 Refresh cadence and cost / Cadencia y coste del refresco

- Schedule: weekly cron (`17 5 * * 1`) plus `workflow_dispatch` and a push
  trigger on `scripts/build-data.mjs` changes. Observed cluster 2026-12-05/06:
  10 refresh commits in two days (source movement + manual runs).
- Per-refresh cost: `build-data.mjs` fetch + `validate-snapshot.mjs` (reads the
  170 KB file, milliseconds) + `--verify` (one SHA-256 pass) +
  `check-readme.mjs --write` (reads `meta.counts` only) + a ~170 KB text PR diff
  that GitHub renders and reviews like any other diff.
- A week with no upstream movement produces no diff and no PR at all (the
  workflow keeps the previous `generatedAt`).

### 2.4 Impact on goldens and README checks / Impacto en goldens y checks del README

- **Goldens: zero.** `model-router/test/__golden__/` holds renderer strings
  built from test fixtures; no golden references the snapshot (verified by
  grep for `models-enriched`/`rawBenchmarks` across the golden files).
- **check:readme: negligible.** It parses only the `meta.counts` block; the
  file's total size never enters the comparison.
- **validate-snapshot / --verify: O(170 KB),** milliseconds; already gated in
  `refresh-data.yml` and CI.

---

## 3. Which fields carry the weight / Qué campos tienen peso

Byte cost per field (field name + value, across all 279 entries), as a share
of the `models` object (169,568 B):

Coste en bytes por campo (nombre + valor, en las 279 entradas), como porcentaje
del objeto `models` (169,568 B):

| Field / Campo | Bytes | % of `models` | Why it is heavy / Por qué pesa |
| --- | --- | --- | --- |
| `rawBenchmarks` | 31,643 | 18.7 % | Verbatim upstream benchmark rows picked from showdown / chinese-llm-benchmark. Provenance payload kept for auditability of the ranking; the largest trim candidate (section 5). |
| `cost` | 16,993 | 10.0 % | Per-token pricing structure (input/output/cache prices) per model. |
| `bench` | 15,434 | 9.1 % | Curated leaderboard scores per benchmark dimension — the quality data the panel shows. |
| `rank` | 8,393 | 4.9 % | Ranking position objects per benchmark. |
| `effortOptions` | 8,308 | 4.9 % | Allowed reasoning-effort levels per model. |
| `sources` | 7,701 | 4.5 % | Per-entry provenance URLs (which upstream supplied the data). |
| `label` | 7,379 | 4.4 % | Human-readable display names. |
| `releaseDate` | 7,270 | 4.3 % | ISO dates per model. |
| `outputPriceCny` | 6,030 | 3.6 % | CNY price variants for the bilingual panel. |
| `costPer1kCny` | 5,646 | 3.3 % | CNY cost-per-1k variants. |
| `family` | 5,529 | 3.3 % | Family grouping used for same-family benchmark estimates. |
| `openWeights` | 5,438 | 3.2 % | Open-weights flags and license notes. |
| *(rest)* | ~5,450 | ~3.2 % | Model-id keys plus JSON punctuation. |

The heavy fields are not accidental: price/benchmark data is structurally
verbose (multi-currency, per-dimension scores, per-source provenance), and the
snapshot deliberately keeps provenance (`rawBenchmarks`, `sources`) so every
figure can be traced back to the upstream row that produced it — that is the
auditability the integrity story (#218/#277) relies on.

Los campos pesados no son accidentales: el dato de precio/benchmark es
estructuralmente verboso (multi-divisa, puntuaciones por dimensión, procedencia
por fuente), y el snapshot conserva deliberadamente la procedencia
(`rawBenchmarks`, `sources`) para poder trazar cada cifra hasta la fila upstream
que la produjo.

---

## 4. Options considered / Opciones consideradas

### A. Git LFS — rejected /rechazada

- GitHub LFS billing (storage + bandwidth) for a file whose entire history
  already packs to 74 KB.
- Every workflow, clone and CI step would need `git-lfs` installed;
  `refresh-data.yml`, `test-packaging.mjs` and the manifest/pin flow all assume
  a plain file on disk.
- The problem LFS solves (large binaries that bloat clones) does not apply:
  delta-compressed JSON of ~170 KB is cheap.

### B. Runtime download only, drop the bundled copy — rejected /rechazada

- The runtime already downloads and verifies a fresher snapshot (#218/#277,
  TTL 7 days, retries #307) — but the committed copy is fallback #2 in the
  resolution order and the **offline guarantee**: "a fresh machine with no
  network still gets a full panel".
- Removing it would break that guarantee, and tests/e2e fixtures that read the
  bundled file would need network or new fakes.
- Weight saving: ~170 KB in the working tree, ~74 KB in history. Not worth the
  regression risk.

### C. Status quo, documented — chosen /elegida

- 170 KB per version, reviewed in every refresh PR (never pushed to `main`
  directly), schema-gated (#400) and hash-pinned (#277).
- History cost measured at 74 KB delta-compressed for 8 weeks of weekly-ish
  refreshes.
- The decision, its metrics and its triggers are now written down here, which
  is exactly what the issue asked for: "Si se elige status quo: justificación
  escrita y revisitable en el próximo round."

---

## 5. Trim candidates if the file grows / Candidatos de recorte si el fichero crece

If a future round needs to shrink the snapshot without breaking the offline
guarantee, in order of expected saving:

1. **Drop or sample `rawBenchmarks`** (−~31 KB, −18.7 %): provenance-only data;
   the runtime exposes it but no computation depends on it. Would need a schema
   bump (`meta.schema`) and a `validate-snapshot.mjs` update.
2. **Shorten `sources` URLs to source ids** (−~6 KB): `meta.sources` already
   declares the full URLs; per-entry repetition is redundant.
3. **Single-currency prices** (−~11 KB): drop the CNY variants and convert at
   render time from `cost`.

None of these is needed today; they are recorded so the next round does not
have to re-derive them.

Ninguno es necesario hoy; quedan registrados para que la próxima ronda no tenga
que volver a derivarlos.

---

## 6. Guardrails and revisit triggers / Salvaguardas y disparadores de revisión

Revisit this decision (re-measure everything in section 2) when any of these
holds:

- The snapshot exceeds **500 KB** (≈3× today): start with the section 5 trims.
- The delta-compressed history of the file exceeds **5 MB**, or the repo pack
  grows past **50 MB**: reconsider LFS or history pruning.
- The extension packaging budget changes, or the offline guarantee is dropped
  by product decision (that would reopen option B).
- `meta.counts` stops tracking reality (more than ~2× the models in the live
  catalog): the snapshot may be carrying stale bulk.

Revisar esta decisión (voltando a medir todo en la sección 2) cuando se cumpla
alguno de estos:

- El snapshot supera **500 KB** (≈3× hoy): empezar por los recortes de la
  sección 5.
- El historial delta-comprimido del fichero supera **5 MB**, o el pack del repo
  crece más de **50 MB**: reconsiderar LFS o poda de historial.
- Cambia el presupuesto de empaquetado de la extensión, o la garantía offline
  se elimina por decisión de producto (eso reabriría la opción B).
- `meta.counts` deja de reflejar la realidad (más del ~2× de modelos del
  catálogo en vivo): el snapshot puede estar cargando volumen obsoleto.

---

## 7. Schema validation / Validación de esquema

No new validator is needed: `scripts/validate-snapshot.mjs` (issues #400/#411)
already enforces the field-level schema (required fields, numeric types,
credential-free URLs) and is gated in `refresh-data.yml` **before** the refresh
PR opens, re-run in CI, and asserted against the shipped file by
`validate-snapshot.test.mjs`. The integrity chain (manifest + pinned digest,
#218/#277) is documented in `docs/model-data.md`. This document records only
the *weight* decision; the validation story is already closed.

No se necesita un validador nuevo: `scripts/validate-snapshot.mjs` (issues
#400/#411) ya aplica el esquema a nivel de campo y está gateado en
`refresh-data.yml` antes de abrir el PR de refresco, se re-ejecuta en CI y se
asserta contra el fichero distribuido en `validate-snapshot.test.mjs`.
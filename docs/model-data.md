# Model data pipeline / Datos de modelos: origen, créditos y actualización

> Bilingual reference (ES/EN) split out of the README by issue #337.
> Where the benchmark, vendor, price and speed figures shown by the session catalog come from, how they are refreshed by CI, and how third-party data integrity is verified.
>
> Referencia bilingüe (ES/EN) separada del README por la issue #337.
> De dónde salen las cifras de benchmarks, fabricante, precio y velocidad que muestra el catálogo de sesión, cómo las actualiza CI y cómo se verifica la integridad de los datos de terceros.

---

## 1. Where the benchmarks come from / De dónde salen los benchmarks

`scripts/build-data.mjs` crosses three public, key-free sources and writes the snapshot:

```mermaid
flowchart LR
    A[Weekly GitHub Action<br/>refresh-data.yml] -->|fetch| B[public sources:<br/>models.dev · chinese-llm-benchmark · showdown]
    B -->|scripts/build-data.mjs| C[models-enriched.json<br/>~170 KB, shipped in the extension]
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

The snapshot weighs ~170 KB and ships inside the extension, so the panel works without
network; if the file is older than a week, the most recent one is downloaded and cached in
`artifacts/`. How much repository weight that versioned file is allowed to carry —
which fields cost the most bytes, why it stays committed instead of Git LFS or
runtime-download-only, and the triggers to revisit — is decided and measured in
[`docs/snapshot-weight-strategy.md`](snapshot-weight-strategy.md) (issue #468).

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

`scripts/build-data.mjs` cruza tres fuentes públicas y sin clave, y escribe la instantánea:

```mermaid
flowchart LR
    A[GitHub Action semanal<br/>refresh-data.yml] -->|fetch| B[fuentes públicas:<br/>models.dev · chinese-llm-benchmark · showdown]
    B -->|scripts/build-data.mjs| C[models-enriched.json<br/>~170 KB, vía en la extensión]
    C -->|cruce por id normalizado| D[enrichment en runtime<br/>enrichment.mjs]
    D --> E[Catalog tab:<br/>columna «Origen del dato»]
    D --> F[Comparativa / 3D:<br/>notas y estimaciones de benchmark]
    G[Heurística vendor-hints.mjs] -.último recurso.-> D
```

| Fuente | Aporta |
| --- | --- |
| [`anomalyco/models.dev`](https://github.com/anomalyco/models.dev) | Fabricante, familia, contexto, capacidades y precio de API. Se filtra a los proveedores creadores; el recuento exacto de ids únicos queda marcado en `meta.counts`. |
| [`jeinlee1991/chinese-llm-benchmark`](https://github.com/jeinlee1991/chinese-llm-benchmark) | Notas reales de razonamiento, código, agentes, `TAU` y `Terminal-Bench`. Es la fuente de calidad. |
| [`verseles/showdown`](https://github.com/verseles/showdown) | Velocidad de salida y latencia del primer token. Se usa como contraste y para completar familias. |

La instantánea pesa ~170 KB y va dentro de la extensión, así que el panel
funciona sin red; si el fichero tiene más de una semana, se intenta descargar el más
reciente y se cachea en `artifacts/`. Cuánto peso de repositorio puede acumular ese
fichero versionado —qué campos cuestan más bytes, por qué se mantiene commiteado en
lugar de Git LFS o de descarga solo en runtime, y los disparadores para revisarlo—
está decidido y medido en [`docs/snapshot-weight-strategy.md`](snapshot-weight-strategy.md)
(issue #468).

> No hay ninguna API pública y sin clave que devuelva notas de calidad: LMArena responde
> 403, Artificial Analysis 401 y el dataset de HuggingFace está restringido. Por eso el
> ranking se construye con un repositorio mantenido en GitHub en lugar de consultarse en vivo.

> **In English:** model metadata is never invented at runtime. A weekly GitHub Action
> refreshes `models-enriched.json` from three public sources (models.dev for vendor/price,
> chinese-llm-benchmark for quality notes, showdown for speed); the runtime enriches each
> catalog model by normalized-id lookup, falls back to same-family estimates, and only as a
> last resort infers the vendor from the id itself (`vendor-hints.mjs`, anchored segment
> prefix matching). The Catalog tab shows exactly which origin supplied each value in the
> **Data origin** column, and estimated benchmark notes are always flagged as such.

## 2. Data sources and credits / Fuentes de datos y créditos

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

### Legal basis for the reuse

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

### The `~` tilde in the notes

When the benchmark did not measure **that** exact model but did measure variants of its
own family, the panel computes the **per-metric median** of those variants and marks it
with `~`:

- `deepseek-v4-flash` → estimated from `deepseek-v4-flash-0424`.
- `qwen3.6` → median of the four measured `qwen3.6-*` variants.

The family search goes **only downwards** (`qwen3.6-*` yes, `qwen3.8-flash` no), so it
does not drag an entire product line, and it is always presented as an estimate, never as
a direct measurement. Without this rule, a model with a known vendor and price but no
exact note was left with no quality reference at all.

### Models with no public price

18 of the 70 measured models publish no rate. They cannot be placed on a price axis, so
instead of piling them at the expensive end — which made them look like the priciest ones
— the 3D map draws them **hollow, in a separate lane** off the X axis, and the table
leaves their cost as `—`.

Ninguno de estos datos es propio: todo el mérito es de los proyectos que los publican. Se
enumeran aquí para que quede claro de dónde sale cada cifra y bajo qué condiciones se usa.

| Origen | Qué se usa | Licencia | Enlace |
| --- | --- | --- | --- |
| **anomalyco/models.dev** (antes `sst/models.dev`) | Fabricante, precios, contexto, capacidades y pesos abiertos | **MIT** | <https://github.com/anomalyco/models.dev> |
| **jeinlee1991/chinese-llm-benchmark** | Todas las notas de benchmark | **Sin licencia declarada** | <https://github.com/jeinlee1991/chinese-llm-benchmark> |
| **verseles/showdown** | Velocidad de salida y latencia del primer token | **AGPL-3.0** | <https://github.com/verseles/showdown> |
| **three.js** | Dibujo de la pestaña 3D (empaquetado, funciona sin conexión) | **MIT** | <https://github.com/mrdoob/three.js> |

Dos matices de licencia que conviene tener presentes:

- **`verseles/showdown` es AGPL-3.0.** De ahí solo se extraen **valores numéricos** de
  velocidad y latencia —no se copia código ni se enlaza su biblioteca—, pero la licencia
  está declarada y el origen acreditado. Si prefieres no depender de una fuente AGPL,
  quitarla solo cuesta el eje de velocidad del 3D y la columna *Velocidad* de la tabla.
- **`jeinlee1991/chinese-llm-benchmark` no declara licencia.** Es un repositorio público
  de investigación con las puntuaciones ya publicadas; solo se reproducen esos números,
  sin copiar su código ni su texto. Si el proyecto publica una licencia más adelante,
  conviene revisarla.

El script que hace el cruce (`scripts/build-data.mjs`) deja constancia de las tres URLs en
`meta.sources` de la instantánea, y la pestaña **Guía** del panel las muestra con enlace
directo.

Las dos fuentes de GitHub van **fijadas a un SHA de commit** en `SOURCE_URLS`, de modo que
una reconstrucción descarga bytes idénticos y reproduce los hashes de `manifest.json`;
`models.dev` es una API versionada y no admite fijación. Para actualizar una fijación:
mirar el HEAD del repositorio fuente (`gh api repos/<owner>/<repo>/commits/main --jq .sha`),
sustituir el SHA en `SOURCE_URLS`, regenerar (`node scripts/build-data.mjs`) y commitear la
instantánea junto con la nueva fijación.

### Base legal de la reutilización

Esta instantánea es una **recopilación derivada con estructura propia**, no una copia de
ningún proyecto. En concreto:

- **Solo se extraen hechos numéricos** (precios, tamaños de contexto, puntuaciones,
  velocidades). Los datos y las cifras no son objeto de derechos de autor.
- **No se copia código, ni texto, ni el diseño de las tablas, ni el criterio de selección
  y ordenación** de ninguna fuente. Esos elementos —los únicos que sí son protegibles— se
  quedan fuera.
- **No se redistribuye ningún fichero original.** Se descargan en tiempo de compilación y
  se descartan; lo que se publica son valores sueltos reorganizados.
- **Cada fuente conserva todos sus derechos**, con atribución visible en la tabla de
  arriba, en la pestaña Guía y dentro del propio JSON.

La procedencia **viaja con los datos**: `meta.licenses` guarda, por cada origen, el
repositorio, la licencia, el enlace y **qué se tomó exactamente**; `meta.notice` resume la
base anterior. Así, aunque alguien copie solo el fichero `.json`, la licencia y el origen
van con él.

**Retirada inmediata.** Si alguna fuente pide que se dejen de usar sus datos, basta con
borrar su entrada de `SOURCE_URLS` en `scripts/build-data.mjs`, volver a ejecutar el script
y los valores desaparecen de la instantánea; el panel sigue funcionando con el resto. Es un
cambio de una línea.

> Nada de esto es asesoramiento jurídico: es la justificación de por qué este proyecto usa
> datos públicos de la forma en que lo hace. Si el panel se fuese a explotar
> comercialmente, conviene una revisión profesional.

### La tilde `~` en las notas

Cuando el benchmark no midió **ese** modelo exacto pero sí variantes de su misma familia,
el panel calcula la **mediana por métrica** de esas variantes y la marca con `~`:

- `deepseek-v4-flash` → estimado a partir de `deepseek-v4-flash-0424`.
- `qwen3.6` → mediana de las cuatro variantes `qwen3.6-*` medidas.

La búsqueda de familia es **solo hacia abajo** (`qwen3.6-*` sí, `qwen3.8-flash` no), para
no arrastrar una línea de producto entera, y siempre se presenta como estimación, nunca
como una medida directa. Sin esta regla, un modelo con fabricante y precio conocidos pero
sin nota exacta se quedaba sin ninguna referencia de calidad.

### Modelos sin precio público

18 de los 70 modelos medidos no publican tarifa. No se pueden situar en un eje de precio,
así que en lugar de amontonarlos en el extremo caro —lo que los hacía parecer los más
caros— el 3D los dibuja **huecos, en un carril aparte** fuera del eje X, y la tabla los
deja con coste `—`.

## 3. Automatic refresh / Actualización automática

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

`.github/workflows/refresh-data.yml` regenera la instantánea los lunes a las 05:17 UTC,
cuando cambia `scripts/build-data.mjs`, y a mano con *Run workflow*. **Nunca hace push
directo a `main`**: si el resultado difiere, la ejecución verifica la instantánea con
`--verify` y abre (o actualiza) la PR `chore/refresh-model-data` con el JSON regenerado y
su manifiesto, que se fusiona tras revisión. Si el resultado es idéntico no abre nada.
Como el script conserva el `generatedAt` cuando nada más cambia, dos ejecuciones seguidas
producen un fichero byte a byte igual.

```bash
node scripts/build-data.mjs   # regenerar en local
```

## 4. Third-party data integrity / Integridad de los datos de terceros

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

Cada ejecución de `scripts/build-data.mjs` escribe `model-router/data/manifest.json` con
el SHA-256 de la instantánea generada, de los ficheros `.js` vendorizados
(`model-router/vendor/`) y de cada descarga de models.dev, showdown y jeinlee1991.
Para comprobar localmente que lo commiteado coincide byte a byte con lo que se generó:

```bash
node scripts/build-data.mjs --verify   # 0 = todo OK, 1 = hay artefactos alterados, 2 = falta el manifiesto
```

Desde la issue #218 el loader también verifica la instantánea en runtime: `SNAPSHOT_URL`
apunta a la rama mutable `main`, así que `enrichment.mjs` descarga
`model-router/data/manifest.json` y solo acepta la copia remota si su SHA-256 coincide con
el declarado por el manifiesto (el mismo que regenera `refresh-data.yml` en la PR revisada).
Desde la issue #234 ambos ficheros se piden en paralelo (`Promise.allSettled`) con un timeout
de 8 s por petición y un deadline común de 10 s para el par, en lugar de los ~16 s secuenciales
que llegaban a costar. Ese deadline común usa un temporizador *ref'd* a propósito (issue #247,
documentado en la issue #260): si un fetch queda colgado, puede retrasar el cierre del proceso
hasta 10 s, porque mientras la pareja está en vuelo hay trabajo real que esperar; el temporizador
se limpia en cuanto ambas peticiones se resuelven, así que los llamantes normales no observan
ningún retraso. Ante un desajuste, un timeout o cualquier error de red, la remota se
descarta y se usa la copia cacheada local. No hay un SHA fijado estático en el código — eso volvería
obsoleta cada refresh—: la referencia es siempre el manifiesto que sirve el propio flujo de
refresh. `loadEnrichment` expone el resultado en `integrity` (`"verified"`, `"fallback"` o
`null`). El manifiesto sigue sirviendo, además, para auditar el origen del contenido.

Se puede usar el SHA del manifiesto como clave de caché (issue #241): cada vez que el SHA
cambia, la caché se invalida automáticamente, evitando servir datos obsoletos cuando la
instantánea se regenera.

Desde la issue #277, junto al `manifest.json` se commitea `model-router/data/manifest.pin.json`,
un fichero minúsculo (`{ schema, algorithm, target, sha256 }`) que guarda el SHA-256 del propio
manifiesto. Rompe el par *tofu* instantánea+manifiesto: como `enrichment.mjs` valida la copia
remota contra un digest que llega por el canal mutable (`main`), quien controle ese canal podría
reescribir las dos mitades de la comprobación. El pin es una referencia que no viaja por ese canal:
el loader exige que el manifiesto descargado hashée al valor del pin *antes* de aceptar su digest de
la instantánea. `scripts/build-data.mjs` regenera manifiesto y pin juntos en la misma PR revisada que
abre `refresh-data.yml` (ciclo semanal, `cron: 17 5 * * 1`), así que el pin es determinista a partir de
los bytes del manifiesto y no lleva marca de tiempo propia: una ejecución sin cambios upstream escribe
cero líneas de diff, igual que el manifiesto. `node scripts/build-data.mjs --verify` comprueba además
que pin↔manifiesto están de acuerdo; si discrepan, el *verify* falla y el runtime rechazaría cada fetch
legítimo.

Para que el drift no quede invisible entre releases, `.github/workflows/integrity-schedule.yml` ejecuta
**a diario** (`cron: 37 6 * * *`) el `scripts/check-release-integrity.mjs` sin `--scope-to` sobre `main`,
con el historial completo y todas las etiquetas. Emite una anotación `::error::` por cada anomalía detectada
(etiquetas huérfanas, etiquetas movidas al árbol equivocado, un commit de bump sin su etiqueta o su sección
de CHANGELOG) para que los hallazgos se vean en la UI de Actions, no solo en el log crudo. Es de solo lectura:
nunca escribe, commitea, pushea ni abre PR. Su función es restaurar la visibilidad del gate *post-push* de
`release.yml`, que desde #270 va acotado a la versión que subió cada run y por eso ya no se pone rojo ante
drift externo por sí solo.

Desde la issue #292 esa degradación deja de ser silenciosa. Cada rechazo de
`fetchVerifiedSnapshot` (fallo de la pareja, manifiesto ilegible, manifiesto sin digest,
desajuste del pin, digest que no cuadra, instantánea sin modelos) escribe **una única**
línea por `console.warn` con la causa concreta:

```
[model-router] Falling back to existing catalog (snapshot digest did not match the manifest)
```

El motivo también queda en el resultado del loader (`fallbackReason`) y se ofrece al host
mediante el hook opcional `onFallback`, que la extensión replica en el log de sesión con
nivel `warning`. Además `loadEnrichment` expone `snapshotInfo`, que describe la copia que
se está sirviendo de verdad: `source`, `integrity`, `fallbackReason`, `sha256` (digest de
los bytes en uso), `bytes`, `generatedAt`, `ageMs`, `ttlMs` y `expired`. `/catalog` lo
devuelve en el cuerpo como `catalog.snapshot`, junto a las cabeceras `no-store` de siempre,
para que un cliente pueda comprobar integridad y antigüedad sin adivinarlas. El camino
feliz no emite ningún aviso y no cambia su comportamiento.

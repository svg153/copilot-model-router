# Threat model of the loopback server token / Modelo de amenaza del token del servidor loopback

> Bilingual reference (ES/EN) for the per-instance token that guards the local
> Model Router server. Every claim below cites the real source in
> `model-router/server.mjs` (and the renderer files). If the code changes, update
> this document to match it.
>
> Referencia bilingüe (ES/EN) del token por instancia que protege al servidor
> local de Model Router. Cada afirmación cita el código real en
> `model-router/server.mjs` (y los ficheros del renderer). Si cambia el código,
> actualiza este documento para que siga siendo cierto.

Issue #219. This document explains the security decision summarized in the inline
comments at `model-router/server.mjs:80-83` and enforced at
`model-router/server.mjs:389-413` and `model-router/server.mjs:676-690`: the
token is **defense in depth**, not an authentication boundary against a local
user who already owns the machine.

Issue #338 adds §7, which covers a different surface that reaches the same
product: the third-party upstreams consumed by `.github/workflows/refresh-data.yml`
when they regenerate the model-data snapshot. Sections 1-6 are about the control
plane (writes); §7 is about the data plane (what the canvas displays), written with
the same ES/EN bullet pattern.

---

## 1. What the token is / Qué es el token

The server mints one **per-instance secret**: 16 random bytes rendered as a
32-character hex string.

```
model-router/server.mjs:9        import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
model-router/server.mjs:261      const token = randomBytes(16).toString("hex");
model-router/server.mjs:262      entry.token = token;
```

- ES: Es un secreto efímero, distinto en cada arranque del servidor, que solo se
  entrega al canvas. No es una contraseña de usuario ni una credencial de red.
- EN: It is an ephemeral secret, different on every server boot, handed only to
  the canvas. It is not a user password nor a network credential.

## 2. Generation, storage and rotation / Generación, almacenamiento y rotación

- **Generated** fresh inside `startServer` (`model-router/server.mjs:261`). There
  is no on-disk copy: the value lives only in the server's memory (`entry.token`,
  `model-router/server.mjs:262`) and in the HTML of the page it serves.
- **Handed to the renderer** only through the rendered canvas document. The `GET /`
  handler passes it into `renderHtml` as `routerToken`
  (`model-router/server.mjs:699`), which embeds it in the `BOOT` object the page
  serializes (`model-router/renderer/index.mjs:54`).
- **Not cached**: that same HTML response is sent with `Cache-Control: no-store`
  so a page carrying the token cannot outlive the server that minted it
  (`model-router/server.mjs:676-678`, issue #107).
- **Rotated** implicitly by restart: because each boot calls `randomBytes` again,
  a new server instance has a new token. A legitimate canvas that reconnects after
  a restart learns the new value from the freshly loaded page; the client *backoff*
  covers the restart window (`model-router/server.mjs:411`).

## 3. What surface it protects / Qué superficie protege

The token is required on exactly two families of requests:

1. **Every `POST` (mutations).** The guard is the first thing after the `Host`
   check and rejects with `403` when the `X-Router-Token` header does not match
   (`model-router/server.mjs:395-396`). This covers writes to `routing.json` and
   to `routers/` — save, delete, undo, apply (`model-router/server.mjs:525-535`)
   and reset/undo of the config (`model-router/server.mjs:589-590`).
2. **The `GET /events` SSE stream.** Since issue #467 the canvas sends the same
   value in an `Authorization: Bearer …` header — its fetch-based SSE reader can
   set headers, while the old `EventSource` client could not (which is why #197
   had to use a `?token=…` query param). The server validates it **before** any
   connection slot is counted (issue #197).

Both checks reuse `tokenMatches`, a **constant-time comparison**: the candidate
and the expected value are SHA-256 hashed first (so `timingSafeEqual` never throws
on a length mismatch) and the comparison leaks nothing about how close a guess got
(`model-router/server.mjs:99-105`).

**What is deliberately NOT gated on the token:** the state-read `GET`s
(`/routing`, `/defaults`, `/catalog`, `/data`, `/routers`). The inline note explains
why — the unauthenticated `/` page already embeds `BOOT.routerToken`, so demanding
the token on a read "would not raise the bar against a local process"
(`model-router/server.mjs:80-83`, issue #107).

## 4. Threat model / Modelo de amenaza

The loopback server listens on `127.0.0.1` on an ephemeral port. The token, the
`Host` allow-list, the absence of any `Access-Control-Allow-Origin`, and the CSP
`frame-ancestors 'none'` together define what an attacker can and cannot do.

### 4.1 Other local processes (same user) / Procesos locales del mismo usuario

- ES: Un proceso del **mismo usuario** puede leer la página `GET /` sin
  autenticarse, extraer `BOOT.routerToken` y luego firmar `POST` o abrir `/events`.
  El token **no** es una barrera de autenticación contra un atacante que ya ejecuta
  código como ese usuario: es **defensa en profundidad** frente a procesos que no
  acceden al DOM del canvas.
- EN: A process running **as the same user** can fetch `GET /` without credentials,
  read `BOOT.routerToken`, and then forge `POST`s or open `/events`. The token is
  **not** an authentication boundary against an attacker who already runs as that
  user; it is **defense in depth** against local processes that cannot reach the
  canvas DOM.

### 4.2 SSE slot exhaustion (DoS) / Agotamiento de plazas SSE (DoS)

- ES: Antes de #197, `GET /events` no pedía token, así que cualquier proceso
  loopback podía aparcar las 4 conexiones (`SSE_MAX_CONNECTIONS`) y dejar el canvas
  con un `503` permanente, agravado por el *backoff* de ~60 s de #177. El token en
  `/events` se valida **antes** de contabilizar plazas, de modo que una conexión no
  autenticada nunca consume una (`model-router/server.mjs:404-413`).
- EN: Before #197, `GET /events` was token-free, so any loopback process could
  occupy all 4 connections (`SSE_MAX_CONNECTIONS`) and leave the canvas on a
  permanent `503`, made worse by the ~60 s *backoff* from #177. The `/events` token
  is validated **before** slot accounting, so an unauthenticated connection never
  consumes one (`model-router/server.mjs:404-413`).

### 4.3 Cross-origin pages and DNS rebinding / Páginas de otro origen y DNS rebinding

- ES: El servidor nunca envía `Access-Control-Allow-Origin`, así que una página de
  otro origen no puede leer sus respuestas; el guardián de `Host` rechaza cualquier
  valor que no sea `127.0.0.1:<puerto>` (anti DNS-rebinding,
  `model-router/server.mjs:389-391`); y `frame-ancestors 'none'` impide que una
  página externa incruste el canvas y lo maneje con el token que leería allí
  (`model-router/server.mjs:679-690`).
- EN: The server never sends `Access-Control-Allow-Origin`, so a cross-origin page
  cannot read its responses; the `Host` guard rejects anything other than
  `127.0.0.1:<port>` (anti DNS-rebinding, `model-router/server.mjs:389-391`); and
  `frame-ancestors 'none'` stops an external page from iframing the canvas and
  driving it with the token it could read there (`model-router/server.mjs:679-690`).

### 4.4 XSS in the renderer / XSS en el renderer

- ES: Si un atacante lograra inyectar y ejecutar script en el canvas, ya tendría
  acceso al DOM y, por tanto, a `BOOT.routerToken`; contra eso el token no protege.
  La mitigación real contra XSS es la CSP (que limita el origen de los scripts) y
  el saneado de datos, no el token. El texto de los errores se pinta con
  `textContent`, nunca con `innerHTML` (`model-router/renderer/client-routers-core.mjs:18`).
- EN: If an attacker achieved script execution inside the canvas, they already have
  the DOM and therefore `BOOT.routerToken`; the token does nothing against that. The
  actual XSS mitigations are the CSP (which restricts script origins) and data
  sanitization, not the token. Error text is painted with `textContent`, never with
  `innerHTML` (`model-router/renderer/client-routers-core.mjs:18`).

### 4.5 CSP without `'unsafe-inline'` (issue #464)

- ES: La CSP del canvas ya no usa `'unsafe-inline'` en `script-src`/`style-src`.
  Los bloques `<script>` y `<style>` inline se fijan con hashes SHA-256 calculados
  sobre el HTML renderizado (`computeInlineHashes()` en `model-router/renderer/index.mjs`,
  aplicado en `model-router/server/routes.mjs`), equivalentes a un nonce pero sin
  estado por petición. Los atributos `style=""` inline se migraron a clases CSS
  (`.hidden`, `.mb10`, `.m0`, `.catalog-search-input` en `styles-constants-2.mjs`), porque los
  hashes solo cubren bloques `<script>`/`<style>`, no atributos de estilo. Un
  script inyectado sin hash exacto queda bloqueado por la CSP.
- EN: The canvas CSP no longer uses `'unsafe-inline'` in `script-src`/`style-src`.
  Inline `<script>` and `<style>` blocks are pinned by SHA-256 hashes computed over
  the rendered HTML (`computeInlineHashes()` in `model-router/renderer/index.mjs`,
  applied in `model-router/server/routes.mjs`), equivalent to a nonce but without
  per-request state. Inline `style=""` attributes were migrated to CSS classes
  (`.hidden`, `.mb10`, `.m0`, `.catalog-search-input` in `styles-constants-2.mjs`), because
  hashes only cover `<script>`/`<style>` blocks, not style attributes. An injected
  script without an exact hash is blocked by the CSP.

## 5. What the token DOES and does NOT defend / Qué defiende y qué no (límites honestos)

**Defends / Defiende:**

- Unauthorized **writes** from local processes that cannot read the canvas DOM
  (`model-router/server.mjs:395-396`).
- **SSE slot exhaustion** by unauthenticated loopback processes
  (`model-router/server.mjs:404-413`).
- Pairs with no-CORS + `Host` allow-list + `frame-ancestors 'none'` to keep
  **cross-origin** pages out (`model-router/server.mjs:389-391`, `:679-690`).

**Does NOT defend (honest limits) / No defiende (límites honestos):**

- A local attacker **running as the same user** — they can read the unauthenticated
  HTML page and recover the token (`model-router/server.mjs:80-83`). The token is
  defense in depth, not a same-user boundary.
- **State-read `GET`s** by design (they stay token-free; the mitigation there is
  `Cache-Control: no-store` plus the transport defenses,
  `model-router/server.mjs:80-83`).
- A **compromised renderer** (XSS): once script runs, the token is readable.

## 6. How the renderer handles the token without exposing it / Cómo lo maneja el renderer sin exponerlo

- ES: El renderer lo toma una sola vez del `BOOT` de la página y lo guarda en una
  variable de módulo; nunca lo escribe en el log. El formateador de errores del
  servidor (`formatErrorForLog` → `redactToken`) sustituye `?token=…` y `&token=…`
  por `token=<redacted>` en nombre, mensaje y stack, de modo que una URL con
  credenciales citada por un error no acaba en el registro
  (`model-router/server.mjs:197-224`). El lado cliente lo envía como header
  `X-Router-Token` en los `POST` (`model-router/renderer/client-actions.mjs:16`) y
  como header `Authorization: Bearer` en el stream SSE (desde #467; `sseUrl()`
  devuelve solo `/events` y el token ya nunca va en la URL),
  leído de `ROUTER_TOKEN = BOOT.routerToken`
  (`model-router/renderer/client-core.mjs:18`).
- EN: The renderer reads it once from the page's `BOOT` object and keeps it in a
  module variable; it never writes it to a log. The server's error formatter
  (`formatErrorForLog` → `redactToken`) replaces `?token=…` and `&token=…` with
  `token=<redacted>` in name, message and stack, so a credentialed URL quoted by an
  error cannot land in the machine-local log (`model-router/server.mjs:197-224`). The
  client sends it as the `X-Router-Token` header on `POST`s
  (`model-router/renderer/client-actions.mjs:16`) and as an `Authorization: Bearer`
  header on the SSE stream (since #467; `sseUrl()` returns just `/events` and the
  token never rides in the URL), sourced from
  `ROUTER_TOKEN = BOOT.routerToken` (`model-router/renderer/client-core.mjs:18`).

## 7. Compromised upstream / poisoned data in `refresh-data` / Upstream comprometido y datos envenenados en `refresh-data`

The token defends writes. It has nothing to say about the other input the product
consumes: `model-router/data/models-enriched.json`, the snapshot the canvas
downloads at runtime to fill the vendor, price, benchmark and speed columns
(`.github/workflows/refresh-data.yml:4-7`).

### 7.1 The risk / El riesgo

- ES: Ese snapshot no lo escribe este repo: lo genera
  `scripts/build-data.mjs` uniendo tres fuentes de terceros —
  `models.dev/api.json`, `verseles/showdown` y `jeinlee1991/chinese-llm-benchmark`
  (`scripts/build-data.mjs:7-13`, `:51-56`). Si una de esas fuentes se ve
  comprometida o cambia de manos, su contenido entra en el snapshot con valores
  controlados por el atacante (precios, vendor, benchmarks, ids de modelo, cadenas
  de texto). Y como el runtime descarga ese fichero de `main`
  (`model-router/enrichment.mjs:37`, `:42`), un `main` envenenado afecta a cada
  instalación.
- EN: That snapshot is not authored here: `scripts/build-data.mjs` builds it by
  joining three third-party sources — `models.dev/api.json`, `verseles/showdown`
  and `jeinlee1991/chinese-llm-benchmark` (`scripts/build-data.mjs:7-13`, `:51-56`).
  If one of them is compromised or changes hands, attacker-controlled values
  (prices, vendor names, benchmarks, model ids, text fields) flow into the snapshot.
  And because the runtime downloads that file from `main`
  (`model-router/enrichment.mjs:37`, `:42`), a poisoned `main` reaches every install.

The hard part is that integrity alone does not help here: a regeneration run
produces a *self-consistent* snapshot + manifest + pin for malicious inputs, so
digest checks pass. The controls that matter are the ones that keep upstream out of
`main` without a human in the loop, plus the ones that make a bad download loud
instead of silent.

### 7.2 What the repo actually does about it / Qué hace el repo realmente

1. **Refreshed artifacts never land on `main` directly.** The workflow opens (or
   updates) a pull request from `chore/refresh-model-data` with `base: main`
   (`.github/workflows/refresh-data.yml:79-81`), the `infrastructure` label
   (`:84`) and a body that states "The workflow never pushes to `main` directly;
   review the snapshot diff before merging" (`:91`). The diff is the review surface:
   a human reads what upstream changed before installs can. The PR-opening action is
   itself pinned to a commit SHA
   (`uses: peter-evans/create-pull-request@3ffccacd… # v8.1.3`, `:72`), so a
   compromised tag of that third-party action cannot silently swap the step out.
   Issue #30 established this "reviewable PR" rule.
2. **`--verify` runs *before* the PR opens, in the same job.** A PR authored with
   the default `GITHUB_TOKEN` does not trigger other workflows, so a gate placed in
   CI on the bot PR would never run; the workflow therefore verifies the exact bytes
   the PR will carry (`refresh-data.yml:14-18`, `:60-63`).
   `node scripts/build-data.mjs --verify` (`scripts/build-data.mjs:788-789`) checks
   every artifact's SHA-256 against `manifest.json` (`verifyManifest` `:737-758`) **and** that
   `manifest.json` hashes to `manifest.pin.json` (`:760-780`). A tampered or
   half-regenerated pair fails the run before a PR exists.
3. **Third-party raw sources are pinned to commit SHAs** so a rebuild downloads
   byte-identical payloads and reproduces the same hashes
   (`scripts/build-data.mjs:42-50`). `models.dev` is the honest exception: it is a
   versioned API endpoint, not a file at a git ref, so it stays unpinned
   (`:44-45`) — which is precisely why its contribution only becomes visible as a
   diff in a PR that someone must merge.
4. **The suite is dispatched explicitly against the refresh branch.** Since #311 the
   workflow dispatches `test.yml` (lint + full suite) against the branch after the PR
   opens (`refresh-data.yml:93-104`), so the PR shows those checks before it can merge,
   even though the bot authorship suppressed the automatic run.
5. **At runtime, the download is not trusted on sight — and rejection is named.**
   `fetchVerifiedSnapshot` only trusts bytes that match the manifest digest (#218),
   and since #277 the manifest itself must first hash to the pin that ships inside
   the extension package (`model-router/enrichment.mjs:549-557`, `:615-623`;
   `MANIFEST_PIN_FILE` `:33`, `readPinnedManifestSha` `:394-399`). That breaks the
   TOFU pair: an attacker who controls `main` can rewrite snapshot *and* manifest,
   but not the pin that never travels over the mutable channel
   (`scripts/build-data.mjs:708-727`). Every rejection now carries a reason
   (`FALLBACK_REASONS`, `enrichment.mjs:318-324` — e.g. `MANIFEST_PIN_MISMATCH`) that
   is logged and exposed on `/catalog` as `snapshot.fallbackReason`, so a poisoned or
   stripped snapshot degrades visibly instead of masquerading as a healthy catalog
   (`:312-316`).
6. **Release integrity closes the packaging side.** `npm run check:release`
   (`scripts/check-release-integrity.mjs`, core in `scripts/lib/release-integrity.mjs`,
   issues #195/#295) reports phantom releases — a `chore(release): vX.Y.Z` commit on
   `main` without its tag, GitHub release and `CHANGELOG.md` section — so the pin a
   client carries always corresponds to a real, reviewable release rather than to an
   arbitrary commit. Provenance also travels with the generated file itself:
   `meta.sources` plus per-source licence and "what was taken" metadata
   (`scripts/build-data.mjs` `SOURCE_LICENSES` `:57-60`, `meta.sources` `:643`), so whoever audits a snapshot can see
   which upstream produced each field.

### 7.3 Honest limits / Límites honestos

- ES: **La verificación demuestra coherencia interna, no bondad.** `--verify` y el
  pin prueban que snapshot, manifiesto y pin encajan entre sí; no prueban que el
  precio o el benchmark de upstream sean ciertos ni benignos. Un dato válido pero
  falso (un precio inventado, un modelo que no existe) pasa todos los gates: la
  última línea de defensa es la revisión humana del diff antes de mergear.
- EN: **Verification proves consistency, not goodness.** `--verify` and the pin
  prove the snapshot, manifest and pin agree with each other; they do not prove the
  upstream price or benchmark is true or benign. Valid-but-false data (an invented
  price, a model that does not exist) passes every gate. The last line of defence is
  a human reading the diff before merge.
- **There is no publisher signature.** The trust anchor is this repository: `main`
  after a reviewed PR, plus the pin bundled in the shipped package. Integrity is
  SHA-256 tamper-evidence and tamper-resistance, not cryptographic authentication of
  the upstream (no cosign/SLSA attestation on the snapshot).
- **`models.dev` is unpinned** (`scripts/build-data.mjs:44-45`), so two builds at
  different times can legitimately differ; the reviewable PR is what turns that
  variability into an auditable change instead of an automatic update.
- **Poisoned data cannot cross into the control plane.** The snapshot is display and
  matching data: it never grants write access. Mutations still require
  `X-Router-Token` (§3), and the renderer paints text with `textContent`, never with
  `innerHTML` (`model-router/renderer/client-routers-core.mjs:18`, §4.4). The realistic
  blast radius of a fully merged, fully "verified" malicious snapshot is wrong or
  misleading columns in the canvas — and a human routing decision made on those
  wrong facts — not code execution or an unauthorized `routing.json` write.

> No real token values appear in this document by design. Treat any concrete hex
> string in code, docs, or logs as a placeholder.
> Ningún valor real de token aparece en este documento por diseño. Considera
> cualquier cadena hexadecimal concreta en código, docs o logs como un *placeholder*.

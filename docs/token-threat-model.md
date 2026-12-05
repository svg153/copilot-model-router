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
2. **The `GET /events` SSE stream.** `EventSource` cannot send custom headers, so
   the canvas passes the same value as a `?token=…` query param and the server
   validates it **before** any connection slot is counted
   (`model-router/server.mjs:400-413`, issue #197).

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
  `textContent`, nunca con `innerHTML` (`model-router/renderer/client-routers.mjs:18`).
- EN: If an attacker achieved script execution inside the canvas, they already have
  the DOM and therefore `BOOT.routerToken`; the token does nothing against that. The
  actual XSS mitigations are the CSP (which restricts script origins) and data
  sanitization, not the token. Error text is painted with `textContent`, never with
  `innerHTML` (`model-router/renderer/client-routers.mjs:18`).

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
  `X-Router-Token` en los `POST` (`model-router/renderer/client-actions.mjs:7`) y
  como `?token=` en `sseUrl()` (`model-router/renderer/client-actions.mjs:533`),
  leído de `ROUTER_TOKEN = BOOT.routerToken`
  (`model-router/renderer/client-core.mjs:18`).
- EN: The renderer reads it once from the page's `BOOT` object and keeps it in a
  module variable; it never writes it to a log. The server's error formatter
  (`formatErrorForLog` → `redactToken`) replaces `?token=…` and `&token=…` with
  `token=<redacted>` in name, message and stack, so a credentialed URL quoted by an
  error cannot land in the machine-local log (`model-router/server.mjs:197-224`). The
  client sends it as the `X-Router-Token` header on `POST`s
  (`model-router/renderer/client-actions.mjs:7`) and as `?token=` in `sseUrl()`
  (`model-router/renderer/client-actions.mjs:533`), sourced from
  `ROUTER_TOKEN = BOOT.routerToken` (`model-router/renderer/client-core.mjs:18`).

> No real token values appear in this document by design. Treat any concrete hex
> string in code, docs, or logs as a placeholder.
> Ningún valor real de token aparece en este documento por diseño. Considera
> cualquier cadena hexadecimal concreta en código, docs o logs como un *placeholder*.

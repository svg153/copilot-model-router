## Summary

Closes #977

Adds `model-router/test/e2e-conflict-undo.test.mjs`, an end-to-end suite that walks, against the **real** loopback server (throwaway `COPILOT_HOME`, injected catalog, no network mocks), the two flows no other e2e suite covered end to end:

1. **Stale-revision conflict between two separate server processes**: client A (server process 1) lands a `/routers/save` and a `/routing` write; client B (server process 2, its own token, same `COPILOT_HOME`) retries with its pre-write revision fingerprint and receives the curated **412 ClientError manifest** — `code: "revision-conflict"`, the shared neutral wire text (`REVISION_CONFLICT_ERROR`), the current state for rebase (`routers`/`routing`), the live revision, `cache-control: no-store`, no echo of either token and no filesystem path leak. The refusal writes nothing (disk keeps A's state), and B recovers by rebasing on the fresh revision the 412 itself carried; A observes B's rebased write.
2. **Multi-step undo/redo chains with intermediate state pinned at every step**: a ≥3-step `/routers/undo` walk over the snapshot stack (v3 → v2 → v1 → pre-chain, each pop verified on disk and in the HTTP list, ending in the `no-undo-snapshot`/`undo-noop` ClientError 400 when the stack is exhausted) plus the `/routing` backup-swap chain where a repeated undo is the redo (undo → previous, undo → replayed, undo → previous again, each step verified in the response payload and on disk), and the `no-undo-backup` ClientError 400 detail when the backup is gone.

Also documents the flow in `docs/e2e.md` as a new bilingual section 6. The file runs inside `npm test` (the `model-router/test/**/*.test.mjs` glob) and therefore in CI; no `innerHTML` — the renderer is exercised only through its endpoints.

## Checklist

- [x] `npm test` en verde
- [x] README actualizado si cambió comportamiento, endpoints o formato de datos (N/A: solo tests + docs/e2e.md, sin cambios de comportamiento/endpoints)
- [x] Captura o grabación del canvas si hay cambios de UI (N/A: sin cambios de UI)
- [x] Sin secretos ni rutas de usuario en diffs, tests ni fixtures (los tests usan `COPILOT_HOME` desechable y verifican ausencia de fuga de rutas/tokens)

## Evidence

```
> npm test  (node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs")

ℹ tests 1959
ℹ suites 4
ℹ pass 1958
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 255596.7875
```

New file in isolation:

```
> node --test model-router/test/e2e-conflict-undo.test.mjs

✔ dos clientes concurrentes: el rezagado recibe el 412 ClientError con detalle y se rebased (#977)
✔ cadena de undo/redo >=3 pasos con estado intermedio verificado en disco y por HTTP (#977)
✔ ningún flujo de #977 registró errores internos en el servidor (0.2035ms)
ℹ tests 3
ℹ pass 3
ℹ fail 0
```
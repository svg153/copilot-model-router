// Post-persistence orchestration for the loopback server: the routing.json
// write already landed on disk by the time these run, so a failure in a
// follow-up step (subagent-settings push, SSE broadcast) must degrade to a
// 200 that still carries the fresh revision instead of a spurious 500. This
// module owns that curated degradation (record + machine-local reporting + the
// bilingual-safe warning text) and the two notification helpers the routes use
// after a successful persist. It reads routing state directly and calls the SSE
// broadcast, but never the HTTP layer, so it stays free of cycles.

import {
    loadRouting,
    routingRevision,
    routersUndoDepth,
} from "../routing.mjs";
import { broadcastRouting } from "./sse.mjs";

/**
 * Issue #142: the server stays locale-agnostic. It ships a stable, machine
 * readable code (the failing step) next to the curated Spanish fallback so
 * the canvas can translate the note through its own bilingual L(es, en)
 * helper (client-core.mjs) keyed on UI_LANG. The ES text remains for older
 * clients and any code the client does not recognize.
 */
export function degradedWarning(step) {
    return step === "applySubagentSettings"
        ? "Guardado, pero no se pudo aplicar a la sesión activa. Reintenta la aplicación o revisa el registro de la extensión."
        : "Guardado, pero no se pudo notificar a las ventanas abiertas. Reabre el canvas para ver el estado actualizado.";
}

// Issue #120: routing mutations persist first (saveRouting / resetRouting /
// undoRouting) and only then push subagent settings and broadcast over SSE.
// Once the write landed on disk the state IS the new one, so a failure in a
// post-persist step must not answer 500: that left the canvas on a stale
// revision and its next save/retry hit a spurious 412. These steps now
// degrade to a 200 that carries the new revision plus a curated warning, and
// the failure is recorded here so it stays visible in the diagnostics panel
// and the extension log instead of being silently swallowed. Bounded to the
// latest DEGRADED_MAX events; each entry is sanitized (step + error name,
// never a raw message, path or stack).
const DEGRADED_MAX = 25;

/**
 * Builds the per-server degradation tracker. `ctx.reportUnexpected` is the
 * server's #108 machine-local logger (it also owns the injected logError
 * binding); `ctx.entry` is the live connection registry; `ctx.broadcast`
 * (optional) overrides the SSE writer used by the notification steps so tests
 * can inject a failing one.
 */
export function createPersistence(ctx) {
    const { entry, reportUnexpected, broadcast, applySubagentSettings } = ctx;
    const degraded = [];

    function recordDegraded({ endpoint, step, error }) {
        // The full detail (message, name, stack) reaches only the local extension
        // channel; the client-facing record stays generic so it cannot leak even an
        // error class name, matching the #108 sanitization contract.
        reportUnexpected(error);
        degraded.push({
            at: new Date().toISOString(),
            endpoint: String(endpoint ?? ""),
            step,
        });
        if (degraded.length > DEGRADED_MAX) degraded.shift();
    }

    /**
     * Runs the post-persist notification steps, isolating each so a throw becomes
     * a recorded degradation instead of an HTTP 500. Returns the resolved
     * `applied` flag, a user-facing warning ("" when nothing degraded) and the
     * stable code identifying which step degraded ("" when nothing did).
     */
    async function notifyAfterPersist({ endpoint, routing, revision }) {
        let applied = false;
        let warning = "";
        let warningCode = "";
        try {
            applied = await applySubagentSettings(routing);
        } catch (error) {
            recordDegraded({ endpoint, step: "applySubagentSettings", error });
            applied = false;
            warning = degradedWarning("applySubagentSettings");
            warningCode = "applySubagentSettings";
        }
        try {
            // Issue #181: routing mutations also echo the routers undo-stack depth
            // so every tab keeps its "Deshacer disponible: N" chip in sync.
            (broadcast ?? broadcastRouting)(entry, routing, revision, await routersUndoDepth());
        } catch (error) {
            recordDegraded({ endpoint, step: "broadcastRouting", error });
            if (!warning) {
                warning = degradedWarning("broadcastRouting");
                warningCode = "broadcastRouting";
            }
        }
        return { applied, warning, warningCode };
    }

    /** Merges the runtime degraded events into a catalog diagnostics object. */
    function withDegraded(diag) {
        const out = diag ?? {};
        out.degraded = degraded.slice();
        return out;
    }

    /**
     * Issue #181: routers mutations (save/rename/delete/undo) change the undo-stack
     * depth but never touch routing.json, so historically they emitted no SSE frame
     * — a second tab kept showing a stale "Deshacer disponible: N". They now push a
     * routing frame carrying the fresh depth. routing.json itself is unchanged, so
     * the current document is echoed back to keep every tab consistent. A failed
     * notification degrades (recorded) rather than turning a committed mutation into
     * an error reply, matching the #120 post-persist contract.
     */
    async function broadcastRoutersDepth(undos) {
        try {
            const routing = await loadRouting();
            const revision = await routingRevision();
            (broadcast ?? broadcastRouting)(entry, routing, revision, undos);
        } catch (error) {
            recordDegraded({ endpoint: "routers", step: "broadcastRouting", error });
        }
    }

    return { degraded, recordDegraded, notifyAfterPersist, withDegraded, broadcastRoutersDepth };
}

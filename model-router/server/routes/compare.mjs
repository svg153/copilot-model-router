// Issue #943: GET /compare/models — token-guarded model comparator (cost +
// latency). Combines the catalog snapshot (same kill-switched fetch as
// GET /catalog) with the opt-in latency-probe measurements from #919
// (`failoverLatencySnapshot`: empty while MODEL_ROUTER_LATENCY_PROBE is off,
// so every `latencyMs` stays null and the renderer shows «n/d»). Pure merge
// logic lives in compare.mjs; no new network calls are made here — the probe
// snapshot is read from the in-memory store only.

import { applyProviderKillSwitch, loadRouting } from "../../routing.mjs";
import { failoverLatencySnapshot } from "../../failover-trail-store.mjs";
import { buildModelComparison } from "../../compare.mjs";
import { sendJson, tokenMatches } from "../http.mjs";
import { sendCuratedError } from "./reply.mjs";

export function createCompareRoutes({ entry, fetchCatalog, reportUnexpected, latencyHistory }) {
    return async function compareRoutes(req, res, url) {
        if (req.method !== "GET" || url.pathname !== "/compare/models") return false;

        // Token-guarded like /diagnostics and /failover/export: a
        // missing/invalid X-Router-Token is a 401, and sendJson adds no-store
        // (#107) so the snapshot leaves no cacheable trace.
        if (!tokenMatches(req.headers["x-router-token"], entry.token)) {
            sendJson(res, 401, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
            return true;
        }
        try {
            const routing = await loadRouting();
            const catalog = applyProviderKillSwitch(await fetchCatalog({ providerLabels: routing.providerLabels }));
            // Issue #961: the persisted probe ring (re-seeded from
            // latency-history.json at boot) feeds the per-model trend column;
            // unwired ctxs fall back to an empty ring (trend stays null).
            const historySamples = latencyHistory && typeof latencyHistory.snapshot === "function" ? latencyHistory.snapshot() : [];
            sendJson(res, 200, buildModelComparison(catalog, failoverLatencySnapshot(), historySamples));
        } catch (error) {
            sendCuratedError(res, error, reportUnexpected);
        }
        return true;
    };
}

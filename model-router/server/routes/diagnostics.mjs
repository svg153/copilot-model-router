// Issue #918: GET /diagnostics — token-guarded observability snapshot with the
// 429 counters (routes/guards.mjs records every denial), the #894
// normalizeRoutingModels cache stats (hits/misses/evictions + hit ratio) and
// the bounded failover-trail store size. Aggregates only: no bucket keys, no
// tokens, no request text ever leaves the machine. Returns true when handled.

import { normalizationCacheStats } from "../../routing/resolution.mjs";
import { failoverTrailSize, FAILOVER_TRAIL_HISTORY_MAX } from "../../failover-trail-store.mjs";
import { buildDiagnosticsSnapshot } from "../diagnostics.mjs";
import { sendJson, tokenMatches } from "../http.mjs";
import { sendCuratedError } from "./reply.mjs";

export function createDiagnosticsRoutes({ entry, diagnostics, reportUnexpected }) {
    return async function diagnosticsRoutes(req, res, url) {
        if (req.method !== "GET" || url.pathname !== "/diagnostics") return false;

        // Token-guarded like /failover/export and /routers/metrics: a
        // missing/invalid X-Router-Token is a 401, and sendJson adds no-store
        // (#107) so the snapshot leaves no cacheable trace.
        if (!tokenMatches(req.headers["x-router-token"], entry.token)) {
            sendJson(res, 401, { error: "missing or invalid X-Router-Token", code: "invalid-router-token" });
            return true;
        }
        try {
            sendJson(res, 200, buildDiagnosticsSnapshot({
                rateCounters: diagnostics.counters(),
                normalizationStats: normalizationCacheStats(),
                failoverTrailStore: { entries: failoverTrailSize(), historyMax: FAILOVER_TRAIL_HISTORY_MAX },
            }));
        } catch (error) {
            sendCuratedError(res, error, reportUnexpected);
        }
        return true;
    };
}

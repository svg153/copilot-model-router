// Issue #842: catalog/data domain routes extracted verbatim from routes.mjs —
// GET /catalog (kill-switched catalog + diagnostics) and GET /data
// (benchmarks). Returns true when the request was handled.

import {
    applyProviderKillSwitch,
    catalogDiagnostics,
    loadRouting,
} from "../../routing.mjs";
import { sendJson } from "../http.mjs";

export function createCatalogRoutes({ fetchCatalog, fetchBenchmarks, withDegraded }) {
    return async function catalogRoutes(req, res, url) {
        if (req.method === "GET" && url.pathname === "/catalog") {
            const routing = await loadRouting();
            const catalog = applyProviderKillSwitch(await fetchCatalog({
                refresh: url.searchParams.get("refresh") === "1",
                providerLabels: routing.providerLabels,
            }));
            sendJson(res, 200, { catalog, diagnostics: withDegraded(catalogDiagnostics(routing, catalog)) });
            return true;
        }

        if (req.method === "GET" && url.pathname === "/data") {
            sendJson(
                res,
                200,
                await fetchBenchmarks({ refresh: url.searchParams.get("refresh") === "1" })
            );
            return true;
        }

        return false;
    };
}

// Routing diagnostics (issue #84): catalog availability table for roles and
// subagent pins. Pure function over (routing, catalog); the canvas and the
// panel consume it to surface what the live catalog does and does not confirm.

import { modelsFromCatalog, WORKFLOW_ROLES } from "./routing-core.mjs";

/**
 * Diagnostics for the catalog and the routing document: which role/subagent
 * model pins the live catalog actually confirms, and metadata about the
 * catalog source that the canvas can surface as a banner.
 */
export function catalogDiagnostics(routing, catalog) {
    const models = modelsFromCatalog(catalog?.providers);
    const live = catalog?.source === "live";
    return {
        source: catalog?.source ?? "unknown",
        fetchedAt: catalog?.fetchedAt ?? null,
        modelCount: models.length,
        // Issue #643: provider ids excluded by the kill-switch, when any.
        disabledProviders: catalog?.disabledProviders ?? [],
        providers: (catalog?.providers ?? []).map((provider) => ({
            id: provider.id,
            label: provider.label,
            modelCount: (provider.models ?? []).length,
        })),
        roles: Object.fromEntries(
            WORKFLOW_ROLES.map((role) => {
                const model = routing?.roles?.[role]?.model ?? "";
                return [
                    role,
                    {
                        model,
                        available: live ? models.some((entry) => entry.id === model) : null,
                    },
                ];
            })
        ),
        // Subagent pins carry modelPolicy "required", so an id the runtime cannot
        // resolve is a silently dead pin; they are checked like the roles are.
        subagents: Object.fromEntries(
            Object.entries(routing?.subagents?.agents ?? {})
                .filter(([, entry]) => entry?.model)
                .map(([type, entry]) => [
                    type,
                    {
                        model: entry.model,
                        modelPolicy: entry.modelPolicy ?? null,
                        available: live ? models.some((item) => item.id === entry.model) : null,
                    },
                ])
        ),
    };
}

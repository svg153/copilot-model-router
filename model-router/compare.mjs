// Issue #943: pure model-comparison contract (cost/latency comparator).
//
// Merges the catalog snapshot with the opt-in latency-probe measurements
// (#919, failover-trail-store.mjs `failoverLatencySnapshot`) into one flat
// row per model. Pure on purpose: no network calls, no store access, no clock
// — the server route (server/routes/compare.mjs) feeds it the catalog and the
// latency snapshot, and the on-demand renderer chunk (renderer/client-compare.mjs)
// mirrors the same display contract with «n/d» for missing values.
//
// Contract:
//   - catalog: the catalog snapshot shape the renderer already accepts — an
//     array of provider groups or `{ providers: [...] }` (same normalization
//     as renderer/core-dom.mjs `catalogGroups`).
//   - latencySnapshot: `[{ model, latencyMs }]` — empty while the probe is
//     disabled, so every row's `latencyMs` stays null (the «n/d» column).
//   - rows dedupe by model id (first occurrence wins), keep only finite cost
//     numbers (missing price data becomes null, never NaN), and never leak
//     provider error text: only ids, labels, vendors and numbers leave here.
//
// Returns `{ models: Array<{ id, label, vendor, cost: { input, output }, latencyMs }> }`.

function catalogGroups(value) {
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.providers)) return value.providers;
    return [];
}

function finiteNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Build the comparator rows from a catalog snapshot + latency-probe snapshot.
 * @param {unknown} catalog catalog snapshot (array of groups or `{ providers }`)
 * @param {unknown} latencySnapshot `[{ model, latencyMs }]` from #919 (empty = probe off)
 * @returns {{ models: Array<{ id: string, label: string, vendor: string | null, cost: { input: number | null, output: number | null }, latencyMs: number | null }> }}
 */
export function buildModelComparison(catalog, latencySnapshot) {
    // First probe entry per model wins (the store is append-only per probe run).
    const latencies = new Map();
    (Array.isArray(latencySnapshot) ? latencySnapshot : []).forEach((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
        const model = nonEmptyString(entry.model);
        const ms = finiteNumber(entry.latencyMs);
        if (!model || ms === null || ms < 0) return;
        if (!latencies.has(model)) latencies.set(model, ms);
    });

    const seen = new Set();
    const models = [];
    catalogGroups(catalog).forEach((group) => {
        if (!group || typeof group !== "object" || Array.isArray(group)) return;
        (Array.isArray(group.models) ? group.models : []).forEach((model) => {
            if (!model || typeof model !== "object" || Array.isArray(model)) return;
            const id = nonEmptyString(model.id);
            if (!id || seen.has(id)) return;
            seen.add(id);
            const cost = model.cost && typeof model.cost === "object" && !Array.isArray(model.cost) ? model.cost : null;
            models.push({
                id,
                label: nonEmptyString(model.label) || id,
                vendor: nonEmptyString(model.vendor),
                cost: {
                    input: cost ? finiteNumber(cost.input) : null,
                    output: cost ? finiteNumber(cost.output) : null,
                },
                latencyMs: latencies.has(id) ? latencies.get(id) : null,
            });
        });
    });
    return { models };
}

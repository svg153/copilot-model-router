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
// Issue #961: optional persisted latency-probe history feeds a per-model
// trend column. Shape: `[{ at, model, latencyMs }]` (the ring re-seeded from
// latency-history.json at boot). Empty while nothing was ever probed, so
// every row's `trend` stays null (the «n/d» trend cell).
// Issue #979: the trend also carries `recent` — the newest probe latencies
// (oldest-first, rounded, capped at LATENCY_TREND_SPARK_SAMPLES) so the
// renderer can draw a text sparkline of the ring tail without shipping the
// whole (up-to-500) history.
//
// Returns `{ models: Array<{ id, label, vendor, cost: { input, output }, latencyMs, trend: { samples, avg, min, max, recent: number[] } | null }> }`.

// Issue #979: how many persisted samples the trend sparkline draws. Bounded so
// the /compare/models payload stays small regardless of the ring cap (500).
export const LATENCY_TREND_SPARK_SAMPLES = 24;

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
 * Issue #961: aggregate one model's persisted probe samples into the trend
 * cell: how many samples the ring holds for that model plus the mean/min/max
 * of their latencies. Returns null when the model has no valid samples (the
 * renderer then shows «n/d»). Only numbers leave here — never `at` strings or
 * provider text — and the output is rounded to a readable integer.
 *
 * Issue #979: `recent` holds the newest valid samples (oldest-first, rounded
 * to integers, capped at `sparkSamples`) — the tail the renderer sparkline
 * draws. Numbers only, same leak rule as the aggregates.
 *
 * @param {unknown} history `[{ model, latencyMs }]` persisted samples (empty = no trend data)
 * @param {string} model catalog model id to aggregate
 * @param {number} [sparkSamples] issue #979: sparkline window (default LATENCY_TREND_SPARK_SAMPLES)
 * @returns {{ samples: number, avg: number, min: number, max: number, recent: number[] } | null}
 */
export function buildLatencyTrend(history, model, sparkSamples = LATENCY_TREND_SPARK_SAMPLES) {
    let count = 0;
    let sum = 0;
    let min = Number.POSITIVE_INFINITY;
    let max = 0;
    const values = [];
    (Array.isArray(history) ? history : []).forEach((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
        if (nonEmptyString(entry.model) !== model) return;
        const ms = finiteNumber(entry.latencyMs);
        if (ms === null || ms < 0) return;
        count += 1;
        sum += ms;
        values.push(ms);
        if (ms < min) min = ms;
        if (ms > max) max = ms;
    });
    if (count === 0) return null;
    const window = Number.isFinite(sparkSamples) && sparkSamples >= 1 ? Math.floor(sparkSamples) : LATENCY_TREND_SPARK_SAMPLES;
    return {
        samples: count,
        avg: Math.round(sum / count),
        min: Math.round(min),
        max: Math.round(max),
        recent: values.slice(-window).map((ms) => Math.round(ms)),
    };
}

/**
 * Build the comparator rows from a catalog snapshot + latency-probe snapshot.
 * @param {unknown} catalog catalog snapshot (array of groups or `{ providers }`)
 * @param {unknown} latencySnapshot `[{ model, latencyMs }]` from #919 (empty = probe off)
 * @param {unknown} [latencyHistory] issue #961: `[{ at, model, latencyMs }]` persisted samples (empty = no trend)
 * @returns {{ models: Array<{ id: string, label: string, vendor: string | null, cost: { input: number | null, output: number | null }, latencyMs: number | null, trend: { samples: number, avg: number, min: number, max: number, recent: number[] } | null }> }}
 */
export function buildModelComparison(catalog, latencySnapshot, latencyHistory) {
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
                // Issue #961: trend from the persisted probe ring; null when
                // the model was never probed (the renderer shows «n/d»).
                trend: buildLatencyTrend(latencyHistory, id),
            });
        });
    });
    return { models };
}

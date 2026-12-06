// Enrichment: merge the three source maps into the final model index (issue #446).
//
// Takes the Maps returned by the fetch collectors and blends them, applying
// vendor inference, blended-cost tiers, curated overrides, spell-check aliases,
// and dropping dead entries that carry no useful signal for the canvas.

import { normalizeId } from "../../model-router/normalize.mjs";
import { CURATED_OVERRIDES } from "./constants.mjs";
import { vendorFor, blendedCost, tierForCost } from "./helpers.mjs";

/**
 * Merge the three source Maps into a single models dictionary.
 * @param {Map} modelsDev  from collectModelsDev
 * @param {Map} showdown   from collectShowdown
 * @param {Map} benchmarks from collectBenchmarks.index
 * @returns {{ models: Record<string, object>, aliases: Record<string, string> }}
 */
export function merge({ modelsDev, showdown, benchmarks }) {
    const ids = new Set([...modelsDev.keys(), ...showdown.keys(), ...benchmarks.keys()]);
    const models = {};

    for (const id of ids) {
        const meta = modelsDev.get(id);
        const speedEntry = showdown.get(id);
        const bench = benchmarks.get(id);
        const sources = [];
        if (meta) sources.push("models.dev");
        if (speedEntry) sources.push("showdown");
        if (bench) sources.push("jeinlee1991");

        const cost = meta?.cost || speedEntry?.cost || null;
        const blended = blendedCost(cost);

        models[id] = {
            label: bench?.label || meta?.label || speedEntry?.label || id,
            vendor: meta?.vendor || speedEntry?.vendor || bench?.vendor || vendorFor(id) || null,
            family: meta?.family || null,
            releaseDate: meta?.releaseDate || speedEntry?.releaseDate || null,
            cost,
            blendedCost: blended === null ? null : Number(blended.toFixed(4)),
            tier: tierForCost(cost),
            reasoning: meta?.reasoning ?? null,
            effortOptions: meta?.effortOptions || null,
            context: meta?.context ?? null,
            openWeights: meta?.openWeights ?? null,
            speed: speedEntry?.speed || null,
            latencyS: bench?.latencyS ?? null,
            avgTokens: bench?.avgTokens ?? null,
            costPer1kCny: bench?.costPer1kCny ?? null,
            outputPriceCny: bench?.outputPriceCny ?? null,
            bench: bench && Object.keys(bench.bench).length ? bench.bench : null,
            rank: bench && Object.keys(bench.rank).length ? bench.rank : null,
            rawBenchmarks: speedEntry?.rawBenchmarks || null,
            sources,
        };
    }

    // Curated entries for runtime-only ids: injected before the drop filter so
    // they survive even with no numeric data (they carry a vendor).
    for (const [id, curated] of Object.entries(CURATED_OVERRIDES)) {
        if (models[id]) continue;
        models[id] = {
            label: curated.label,
            vendor: curated.vendor,
            family: null,
            releaseDate: null,
            cost: null,
            blendedCost: null,
            tier: null,
            reasoning: null,
            effortOptions: null,
            context: null,
            openWeights: null,
            speed: null,
            latencyS: null,
            avgTokens: null,
            costPer1kCny: null,
            outputPriceCny: null,
            bench: null,
            rank: null,
            rawBenchmarks: null,
            sources: ["curated"],
            curated: true,
        };
    }

    // Drop entries that carry nothing the canvas can show.
    for (const [id, model] of Object.entries(models)) {
        const useful =
            model.vendor || model.cost || model.bench || model.rawBenchmarks || model.speed?.outputTps || model.context;
        if (!useful) delete models[id];
    }

    // Extra spellings that normalize to an existing key, so a runtime id written
    // differently (`deepseek-v4-flash` vs `deepseekv4flash`) still resolves.
    const aliases = {};
    for (const [id, model] of Object.entries(models)) {
        for (const name of new Set([model.label, id])) {
            const alias = normalizeId(name);
            if (alias && alias !== id && !models[alias]) aliases[alias] = id;
        }
    }

    return { models, aliases };
}

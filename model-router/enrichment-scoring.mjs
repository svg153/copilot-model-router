// Scoring and enrichment application logic for the model catalog.
// Extracted from enrichment.mjs (issue #465).
//
// These functions merge snapshot metadata onto runtime models and produce
// the compact leaderboard for the canvas. They depend on the parser helpers
// (enrichment-parsers.mjs) for index lookups and on vendor-hints.mjs for
// heuristic vendor inference.

import { inferVendor as inferVendorShared } from "./vendor-hints.mjs";
import { normalizeKey } from "./normalize.mjs";
import { lookupModel, lookupBench } from "./enrichment-parsers.mjs";

export function inferVendor(modelId) {
    return inferVendorShared(modelId);
}

/**
 * Merges snapshot fields onto one catalog model. Runtime values win where the
 * runtime actually knows something (it is authoritative for Copilot billing and
 * for the vendor it reports); the snapshot fills the gaps.
 */
export function applyEnrichment(model, index) {
    const hit = lookupModel(index, model.id);
    const entry = hit?.entry ?? null;
    const exact = hit?.match === "exact";
    const heuristic = inferVendor(model.id);
    // A model can be an exact hit for vendor and price yet carry no benchmark,
    // so the family estimate is only consulted when the entry has no scores.
    const benchFallback = entry?.bench ? null : lookupBench(index, model.id);

    const vendor = (exact && entry?.vendor) || model.vendor || entry?.vendor || heuristic || null;

    return {
        ...model,
        // The normalized key the benchmark snapshot uses, so the client can match
        // a catalog model against a public leaderboard row without guessing. A
        // BYOK id is provider-qualified ("<provider>/<model>"), so the provider
        // half has to go or the join silently misses.
        key: normalizeKey(String(model.id).split("/").pop()),
        vendor,
        // How the vendor was established, so the UI can be honest about guesses.
        vendorSource: model.vendor
            ? "runtime"
            : exact && entry?.vendor
              ? "snapshot"
              : entry?.vendor
                ? "family"
                : heuristic
                  ? "heuristic"
                  : null,
        tier: entry?.tier || model.tier,
        enrichment: hit?.match ?? null,
        context: entry?.context ?? null,
        reasoning: entry?.reasoning ?? null,
        effortOptions: entry?.effortOptions ?? null,
        cost: entry?.cost ?? null,
        blendedCost: entry?.blendedCost ?? null,
        bench: entry?.bench ?? benchFallback?.bench ?? null,
        // True when the scores come from a sibling variant rather than from a
        // direct measurement, so the UI can mark them as an estimate.
        benchEstimated: !entry?.bench && !!benchFallback,
        benchNote: entry?.bench ? null : (benchFallback?.note ?? null),
        rank: entry?.rank ?? null,
        rawBenchmarks: entry?.rawBenchmarks ?? null,
        speed: entry?.speed ?? null,
        latencyS: entry?.latencyS ?? null,
        costPer1kCny: entry?.costPer1kCny ?? null,
        releaseDate: entry?.releaseDate ?? null,
        openWeights: entry?.openWeights ?? null,
        family: entry?.family ?? null,
        familyMatch: entry?.familyMatch === true,
        // True for snapshot entries hand-curated for runtime-only ids (no
        // upstream source); the UI labels their origin as "snapshot (curated)".
        curated: entry?.curated === true,
        sources: entry?.sources ?? [],
    };
}

/**
 * Compact leaderboard for the canvas: only the models the snapshot actually has
 * scores for, best first. Keeping this derived (rather than shipping the raw
 * snapshot to the iframe) keeps the payload an order of magnitude smaller.
 */
export function benchmarkRows(snapshot) {
    const models = snapshot?.models && typeof snapshot.models === "object" ? snapshot.models : {};
    const rows = [];
    for (const [id, entry] of Object.entries(models)) {
        const bench = entry?.bench;
        if (!bench || !Object.keys(bench).length) continue;
        rows.push({
            id,
            label: entry.label || id,
            vendor: entry.vendor ?? null,
            tier: entry.tier ?? null,
            blendedCost: entry.blendedCost ?? null,
            context: entry.context ?? null,
            releaseDate: entry.releaseDate ?? null,
            reasoning: entry.reasoning ?? null,
            bench,
            rank: entry.rank ?? null,
            speed: entry.speed ?? null,
            latencyS: entry.latencyS ?? null,
            sources: entry.sources ?? [],
        });
    }
    return rows.sort(
        (a, b) => (b.bench.total ?? -1) - (a.bench.total ?? -1) || a.label.localeCompare(b.label)
    );
}

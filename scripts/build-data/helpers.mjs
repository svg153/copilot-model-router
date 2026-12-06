// Pure derivation helpers shared by the fetch and enrich steps (issue #446).
//
// No I/O, no mutable state: every function here is a deterministic transform of
// its arguments, so both the collectors (fetch.mjs) and the merge (enrich.mjs)
// can reuse them without importing each other. Vendor inference and id
// normalization stay in their shared modules (vendor-hints.mjs / normalize.mjs)
// so runtime and build agree exactly (issues #81, #372).

import { inferVendor } from "../../model-router/vendor-hints.mjs";
import { VENDOR_NAMES } from "./constants.mjs";

// Vendor inference lives in model-router/vendor-hints.mjs (single source of
// truth shared with the runtime enrichment). Importing model-router from the
// build script is fine: the dependency only runs one way.
export function vendorFor(id) {
    return inferVendor(id);
}

export function canonicalVendor(raw) {
    if (typeof raw !== "string" && typeof raw !== "number") return null;
    const trimmed = String(raw).trim();
    if (!trimmed || /^(nan|null|undefined|n\/?a|--?)$/i.test(trimmed)) return null;
    const key = trimmed.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
    return VENDOR_NAMES[key] || VENDOR_NAMES[trimmed] || trimmed;
}

/** "76.3%" -> 76.3, "/" -> null, "" -> null. */
export function parseScore(value) {
    const match = String(value ?? "").match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
}

// Regional and plan-specific provider ids carry the same models; prefer the
// global one so the cost figures are not a regional reseller's markup.
export function providerRank(id) {
    let rank = 0;
    if (/-cn$|-sgp$|-ams$/.test(id)) rank += 2;
    if (/token-plan|coding-plan|plan-/.test(id)) rank += 3;
    return rank;
}

/** Blended USD per million tokens, used to infer a price tier. */
export function blendedCost(cost) {
    if (!cost) return null;
    const input = typeof cost.input === "number" ? cost.input : null;
    const output = typeof cost.output === "number" ? cost.output : null;
    if (input === null && output === null) return null;
    if (input === null) return output;
    if (output === null) return input;
    // Real traffic is input-heavy, so weight input higher than output.
    return input * 0.75 + output * 0.25;
}

// Price tier from real per-token cost. A bring-your-own-key model has no price
// category from the runtime, so this is what gives it a comparable tier instead
// of an opaque "byok" label.
export function tierForCost(cost) {
    const blended = blendedCost(cost);
    if (blended === null) return null;
    if (blended < 0.5) return "low";
    if (blended < 3) return "medium";
    if (blended < 15) return "high";
    return "very_high";
}

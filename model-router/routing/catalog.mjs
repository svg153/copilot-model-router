// Model catalog normalization, fallback, and provider labels.
// Issue #445: extracted from routing-core.mjs.

import { applyEnrichment } from "../enrichment.mjs";
import { DEFAULT_PROVIDER_LABELS, EXPENSIVE_TIERS } from "./constants.mjs";

/**
 * A bring-your-own-key provider usually reports its own opaque id (a UUID or a
 * hostname) as the label. Showing that verbatim in the panel is unreadable, so
 * mark it as BYOK and shorten the id; the user can give it a real name in
 * providerLabels (the Catalog tab's provider-label editor prefills it).
 * An empty/missing id still gets the "BYOK · " prefix, which is what the
 * catalog/renderer uses to recognize a generated fallback (issue #83).
 *
 * @param {string | null | undefined} providerId
 * @returns {string}
 */
export function fallbackProviderLabel(providerId) {
    const id = String(providerId ?? "").trim();
    if (!id) return "BYOK · (sin etiqueta)";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return `BYOK · ${id.slice(0, 8)}`;
    }
    if (id.length > 28) return `BYOK · ${id.slice(0, 12)}…`;
    return id;
}

/**
 * The catalog is fetched live from the session (see normalizeCatalog). This is
 * only what the canvas shows when that call fails — a session without auth, or
 * an older runtime — so the panel still renders something useful.
 *
 * @type {import("./types.mjs").CatalogModel[]}
 */
export const FALLBACK_MODELS = [
    { id: "claude-opus-5.5", label: "Claude Opus 5.5", tier: "high" },
    { id: "claude-haiku-5.5", label: "Claude Haiku 5.5", tier: "low" },
    { id: "gpt-5.4-mini", label: "GPT-5.4 mini", tier: "low" },
];

/**
 * @param {Record<string, string>} [providerLabels]
 * @returns {import("./types.mjs").CatalogProvider[]}
 */
export function buildFallbackCatalog(providerLabels = DEFAULT_PROVIDER_LABELS) {
    const groups = new Map();
    for (const model of FALLBACK_MODELS) {
        const slash = model.id.indexOf("/");
        const providerId = slash > 0 ? model.id.slice(0, slash) : "copilot";
        let group = groups.get(providerId);
        if (!group) {
            group = {
                id: providerId,
                label: providerLabels[providerId] || (providerId === "copilot" ? "GitHub Copilot" : fallbackProviderLabel(providerId)),
                ordering: slash > 0 ? 1 : 0,
                models: [],
            };
            groups.set(providerId, group);
        }
        group.models.push(model);
    }
    return [...groups.values()];
}

/**
 * Normalizes the session's own model list (session.rpc.model.list) into the
 * catalog shape the canvas renders and the policy text reasons about.
 *
 * Nothing about which models exists is hard-coded here: ids, display names,
 * vendors and price tiers all come from the runtime, so a model added to the
 * plan (or a provider added to the machine) shows up without touching this file.
 * BYOK models are recognized by the `provider/model` id shape the runtime gives
 * them, so no provider id has to be maintained either.
 *
 * `enrichment` is the public snapshot loaded by enrichment.mjs. It only fills
 * gaps the runtime leaves — notably the vendor and per-token price of a BYOK
 * model — so passing null simply yields the runtime's own view.
 *
 * @param {{ list?: any[]; modelPriceCategories?: any[]; providers?: any[] } | null | undefined} modelList - the runtime's session.rpc.model.list payload.
 * @param {Record<string, string>} [providerLabels] - provider id → display label overrides.
 * @param {{ index?: Record<string, any> } | null} [enrichment] - the enrichment snapshot (or null for the runtime-only view).
 * @returns {import("./types.mjs").CatalogProvider[]}
 */
export function normalizeCatalog(modelList, providerLabels = DEFAULT_PROVIDER_LABELS, enrichment = null) {
    const entries = Array.isArray(modelList?.list) ? modelList.list : [];
    const prices = new Map(
        (Array.isArray(modelList?.modelPriceCategories) ? modelList.modelPriceCategories : [])
            .filter((entry) => entry?.id)
            .map((entry) => [entry.id, entry.priceCategory])
    );
    const known = new Map(
        (Array.isArray(modelList?.providers) ? modelList.providers : [])
            .filter((entry) => entry?.id)
            .map((entry) => [entry.id, entry])
    );

    const groups = new Map();

    for (const entry of entries) {
        if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
        if (entry.model_picker_enabled === false) continue;

        const slash = entry.id.indexOf("/");
        const isByok = slash > 0;
        const providerId = isByok ? entry.id.slice(0, slash) : "copilot";
        const descriptor = known.get(providerId);

        let group = groups.get(providerId);
        if (!group) {
            group = {
                id: providerId,
                label:
                    descriptor?.label ||
                    providerLabels[providerId] ||
                    (isByok ? fallbackProviderLabel(providerId) : "GitHub Copilot"),
                ordering: descriptor?.ordering ?? (isByok ? 1 : 0),
                models: [],
            };
            groups.set(providerId, group);
        }

        const base = {
            id: entry.id,
            // A BYOK entry reports its own provider-qualified id as the display
            // name, so use the model half of the id instead.
            label: isByok ? entry.id.slice(slash + 1) : entry.name || entry.id,
            vendor: entry.vendor || null,
            // Prefer the per-model field: the price-category map omits some
            // models (HydraFusion among them). A BYOK model is not metered
            // against the Copilot plan and reports neither, so the snapshot's
            // inferred tier is what fills that in.
            tier:
                entry.model_picker_price_category ||
                prices.get(entry.id) ||
                (isByok ? "byok" : "unknown"),
            external: isByok,
        };

        group.models.push(
            enrichment?.index ? applyEnrichment(base, enrichment.index) : base
        );
    }

    const providers = [...groups.values()].sort(
        (a, b) => a.ordering - b.ordering || a.label.localeCompare(b.label)
    );
    for (const provider of providers) {
        provider.models.sort((a, b) => a.label.localeCompare(b.label));
    }
    return providers;
}

/**
 * Flattens a catalog (the shape `normalizeCatalog` returns) into its model entries.
 *
 * @param {import("./types.mjs").CatalogProvider[]} catalog
 * @returns {import("./types.mjs").CatalogModel[]}
 */
export function modelsFromCatalog(catalog) {
    return (Array.isArray(catalog) ? catalog : []).flatMap((group) => group?.models ?? []);
}

/**
 * Model ids the policy should steer bulk work away from.
 *
 * @param {import("./types.mjs").CatalogProvider[]} catalog
 * @returns {import("./types.mjs").ModelId[]}
 */
export function expensiveModelIds(catalog) {
    return catalog
        .flatMap((group) => group.models)
        .filter((model) => EXPENSIVE_TIERS.has(model.tier))
        .map((model) => model.id);
}

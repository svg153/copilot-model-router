// Model-id resolution and healing logic.
// Issue #445: extracted from routing-core.mjs.

import { EFFORT_LEVELS } from "./constants.mjs";
import { ClientError } from "./errors.mjs";

// Issue #894: in-process cache for normalizeRoutingModels (bench #888's
// routing-resolution phase repeats the same normalization over the same
// routing document and catalog array; 162-model catalog x every pin made a
// full catalog scan the dominant routing cost). Entries are keyed by input
// reference identity with a TTL, so a hit only happens when the *same*
// routing object is normalized against the *same* catalog array; any other
// input recomputes exactly as before. Disabled entirely via
// COPILOT_ROUTING_NORMALIZE_CACHE=0|off|false, in which case the hot path
// performs no cache work at all.
const NORMALIZE_CACHE_TTL_MS_DEFAULT = 5000;
const NORMALIZE_CACHE_MAX_ENTRIES = 32;

let normalizeCacheTtlMs = NORMALIZE_CACHE_TTL_MS_DEFAULT;
const normalizeCache = new Map();
const normalizeCacheStats = { hits: 0, misses: 0, entries: 0 };

/** Whether the normalization cache is active; env kill switch for #894. */
export function isNormalizationCacheEnabled() {
    const flag = process.env.COPILOT_ROUTING_NORMALIZE_CACHE;
    return !(flag === "0" || flag === "off" || flag === "false");
}

/** Sets the cache TTL in ms (tests/diagnostics); 0 expires every entry immediately. */
export function setNormalizationCacheTtl(ms) {
    normalizeCacheTtlMs = Number.isFinite(ms) && ms >= 0 ? ms : NORMALIZE_CACHE_TTL_MS_DEFAULT;
}

/** Drops every cached normalization entry and resets the hit/miss counters. */
export function clearNormalizationCache() {
    normalizeCache.clear();
    normalizeCacheStats.hits = 0;
    normalizeCacheStats.misses = 0;
    normalizeCacheStats.entries = 0;
}

/** Observability for the #894 cache: hits, misses and live entry count. */
export function normalizationCacheStats() {
    return { ...normalizeCacheStats, entries: normalizeCache.size, ttlMs: normalizeCacheTtlMs };
}

/** Per-entry copy of a normalized role/subagent entry (fallback array included). */
function cloneNormalizedEntry(entry) {
    if (!entry || typeof entry !== "object") return entry;
    const out = { ...entry };
    if (Array.isArray(out.fallback)) out.fallback = out.fallback.slice();
    return out;
}

/**
 * Structural copy of a cached normalized document. The cache stores one
 * result per input pair and hands it out repeatedly; copying it on every hit
 * keeps callers free to mutate what they receive (persist paths JSON-encode
 * it, previews embed it) without ever corrupting the cached entry, while
 * skipping the expensive part of a hit: the per-pin catalog scan.
 */
function cloneNormalizedDocument(doc) {
    const clone = { ...doc };
    if (clone.roles && typeof clone.roles === "object") {
        clone.roles = Object.fromEntries(
            Object.entries(clone.roles).map(([role, entry]) => [role, cloneNormalizedEntry(entry)])
        );
    }
    if (clone.subagents && clone.subagents.agents && typeof clone.subagents.agents === "object") {
        clone.subagents = {
            ...clone.subagents,
            agents: Object.fromEntries(
                Object.entries(clone.subagents.agents).map(([type, entry]) => [type, cloneNormalizedEntry(entry)])
            ),
        };
    }
    return clone;
}

/**
 * Resolves a persisted model id to the canonical id the catalog actually knows.
 *
 * A bare BYOK id (`qwen3.8-flash`) cannot be resolved by the runtime, which then
 * silently routes to a different model even under `modelPolicy: "required"`, so
 * ids are healed against the catalog wherever they are read or written.
 *
 * An exact hit wins; an id already carrying a provider prefix is returned
 * untouched, because remapping it onto a same-named model of *another* provider
 * would change who is billed; a bare id is resolved only when exactly one catalog
 * model has it as its basename, since guessing is worse than leaving a visible
 * misconfiguration.
 *
 * @param {import("./types.mjs").ModelId} id - the persisted model id to resolve.
 * @param {import("./types.mjs").CatalogModel[]} models - the live catalog's model list (empty = strict no-op).
 * @returns {import("./types.mjs").ModelId} the canonical id, or the input unchanged when it cannot be healed.
 */
export function resolveModelId(id, models) {
    if (typeof id !== "string" || !id) return id;
    const list = Array.isArray(models) ? models : [];
    if (!list.length) return id;
    if (list.some((model) => model?.id === id)) return id;
    if (id.includes("/")) return id;
    const matches = list.filter((model) => typeof model?.id === "string" && model.id.endsWith(`/${id}`));
    return matches.length === 1 ? matches[0].id : id;
}

/**
 * Effort levels a pinned model can actually use. Mirrors the canvas rule:
 * the model's own `effortOptions` when it declares a non-empty list, otherwise
 * the global allowlist. Used to heal a pinned effort exactly the way a pinned
 * model id is healed, so an effort the model cannot honor never persists.
 *
 * @param {import("./types.mjs").ModelId} modelId
 * @param {import("./types.mjs").CatalogModel[]} models
 * @returns {string[]} the allowed effort levels for that model.
 */
function effortOptionsForModel(modelId, models) {
    const model = (Array.isArray(models) ? models : []).find((entry) => entry?.id === modelId);
    if (model && Array.isArray(model.effortOptions) && model.effortOptions.length) {
        return model.effortOptions;
    }
    return EFFORT_LEVELS;
}

/**
 * Shallow copy of `routing` with every pinned model id — each role's and each
 * subagent entry's `model` and every `fallback[]` id — resolved against `models`,
 * and every pinned effort healed against the model it belongs to. An empty
 * catalog makes this a strict no-op, so behavior without a live model list is
 * unchanged. Fallback arrays keep their order and their duplicates.
 *
 * @param {Record<string, any>} routing - the config shape described by
 *   {@link import("./types.mjs").RoutingConfig}; loose here because the function
 *   deliberately tolerates partial/legacy shapes at runtime.
 * @param {import("./types.mjs").CatalogModel[]} models
 * @returns {import("./types.mjs").RoutingConfig} a healed RoutingConfig-shaped object (the input itself when the catalog is empty).
 */
export function normalizeRoutingModels(routing, models) {
    const list = Array.isArray(models) ? models : [];
    if (!routing || typeof routing !== "object" || !list.length) {
        // Strict no-op path: the caller's shape is passed through untouched.
        return /** @type {import("./types.mjs").RoutingConfig} */ (routing);
    }

    // Issue #894 cache lookup: only the exact (routing, models) reference pair
    // can hit, so a stale catalog can never be served — a refreshed catalog is
    // a new array and misses by construction.
    if (isNormalizationCacheEnabled()) {
        const cached = normalizeCache.get(routing);
        if (cached && cached.models === models && cached.expiresAt > Date.now()) {
            normalizeCacheStats.hits += 1;
            return /** @type {import("./types.mjs").RoutingConfig} */ (cloneNormalizedDocument(cached.result));
        }
        normalizeCacheStats.misses += 1;
    }

    const normalizeEntry = (entry) => {
        if (!entry || typeof entry !== "object") return entry;
        const out = { ...entry };
        if ("model" in out) out.model = resolveModelId(out.model, list);
        if (Array.isArray(out.fallback)) out.fallback = out.fallback.map((id) => resolveModelId(id, list));
        // Heal the reasoning-effort pin the same way the model pin is healed: a
        // value the resolved model cannot honor is dropped so it never round-trips.
        // Workflow roles carry `effort`; subagent entries carry `effortLevel`.
        for (const field of ["effort", "effortLevel"]) {
            if (field in out &&
                (typeof out[field] !== "string" || !effortOptionsForModel(out.model, list).includes(out[field]))) {
                delete out[field];
            }
        }
        return out;
    };

    const next = { ...routing };
    if (routing.roles && typeof routing.roles === "object") {
        next.roles = Object.fromEntries(
            Object.entries(routing.roles).map(([role, entry]) => [role, normalizeEntry(entry)])
        );
    }
    if (routing.subagents && typeof routing.subagents === "object" &&
        routing.subagents.agents && typeof routing.subagents.agents === "object") {
        next.subagents = {
            ...routing.subagents,
            agents: Object.fromEntries(
                Object.entries(routing.subagents.agents).map(([type, entry]) => [type, normalizeEntry(entry)])
            ),
        };
    }

    // Issue #894: store the computed result for repeated (routing, models) pairs.
    if (isNormalizationCacheEnabled()) {
        if (normalizeCache.size >= NORMALIZE_CACHE_MAX_ENTRIES) {
            // Insertion-order eviction: the oldest stored pair goes first.
            normalizeCache.delete(normalizeCache.keys().next().value);
        }
        // Store a private copy: the returned `next` may be mutated by the caller
        // (persist paths embed it), and a mutation must never corrupt the cache.
        normalizeCache.set(routing, { models, result: cloneNormalizedDocument(next), expiresAt: Date.now() + normalizeCacheTtlMs });
    }
    return /** @type {import("./types.mjs").RoutingConfig} */ (next);
}

/**
 * Issue #388: every model pin the routing config carries — each role's and each
 * subagent entry's `model` plus their `fallback[]` ids — checked against the
 * live catalog. Returns `{ where, id }` for pins the catalog cannot confirm,
 * using `resolveOrNull` semantics: an empty catalog confirms nothing (no-op),
 * a provider-prefixed id is always accepted, an ambiguous bare id is invalid.
 *
 * @param {Record<string, any>} routing
 * @param {import("./types.mjs").CatalogModel[]} models
 * @returns {import("./types.mjs").InvalidModelPin[]}
 */
export function findInvalidModelPins(routing, models) {
    const list = Array.isArray(models) ? models : [];
    if (!routing || typeof routing !== "object" || !list.length) return [];
    const invalid = [];
    const check = (id, where) => {
        if (typeof id !== "string" || !id) return;
        if (resolveOrNull(id, list) === null) invalid.push({ where, id });
    };
    const checkEntry = (entry, base) => {
        if (!entry || typeof entry !== "object") return;
        check(entry.model, `${base}.model`);
        if (Array.isArray(entry.fallback)) {
            entry.fallback.forEach((id, index) => check(id, `${base}.fallback[${index}]`));
        }
    };
    if (routing.roles && typeof routing.roles === "object") {
        for (const [role, entry] of Object.entries(routing.roles)) {
            checkEntry(entry, `roles.${role}`);
        }
    }
    if (routing.subagents && typeof routing.subagents === "object" &&
        routing.subagents.agents && typeof routing.subagents.agents === "object") {
        for (const [type, entry] of Object.entries(routing.subagents.agents)) {
            checkEntry(entry, `subagents.agents.${type}`);
        }
    }
    return invalid;
}

/**
 * Issue #388: refuses a config whose pins the catalog cannot confirm, so a bad
 * id never persists silently — the runtime would otherwise route to a different
 * model than the pin names. The message is shown verbatim by the canvas.
 *
 * @param {Record<string, any>} routing
 * @param {import("./types.mjs").CatalogModel[]} models
 * @returns {void}
 * @throws {import("./errors.mjs").ClientError} when any pin cannot be confirmed.
 */
export function assertValidModelPins(routing, models) {
    const invalid = findInvalidModelPins(routing, models);
    if (!invalid.length) return;
    const details = invalid.map(({ where, id }) => `${where} → «${id}»`).join("; ");
    throw new ClientError(`Pin(s) de modelo no confirmados por el catálogo actual: ${details}.`, "pins-unconfirmed");
}

/**
 * Resolves an id the way resolveModelId does, but reports failure instead of
 * returning the input: null means "the live catalog cannot confirm this id".
 * An empty catalog is a strict no-op (nothing to check against), and a
 * provider-prefixed id is always accepted because remapping it onto another
 * provider's same-named model would change who is billed.
 *
 * @param {import("./types.mjs").ModelId} id
 * @param {import("./types.mjs").CatalogModel[]} models
 * @returns {import("./types.mjs").ModelId | null} null when the catalog cannot confirm the id.
 */
export function resolveOrNull(id, models) {
    if (typeof id !== "string" || !id) return null;
    const list = Array.isArray(models) ? models : [];
    if (!list.length) return id;
    if (list.some((model) => model?.id === id)) return id;
    if (id.includes("/")) return id;
    const matches = list.filter((model) => typeof model?.id === "string" && model.id.endsWith(`/${id}`));
    return matches.length === 1 ? matches[0].id : null;
}

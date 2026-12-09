/**
 * Recursively canonicalizes a value so that structurally equal values with
 * different nested key insertion order produce the same JSON string
 * (issue #709). Arrays keep element order; primitives (including Date, which
 * JSON.stringify serializes deterministically via toJSON) pass through
 * unchanged. True cycles (a reference reached while it is still on the
 * current traversal path) collapse to a stable marker instead of throwing.
 * Shared but acyclic references are fully serialized: `seen` tracks the
 * active path only, so a value is removed once its subtree is done (issue
 * #722 -- without the delete, the second occurrence of any shared reference
 * became "[Circular]", losing coalescing and colliding with literal
 * {a: X, b: "[Circular]"} structures).
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen] -- active-path cycle guard.
 * @returns {unknown}
 */
function canonicalize(value, seen = new WeakSet()) {
    if (!value || typeof value !== "object") return value;
    if (value instanceof Date) return value; // serialized deterministically by JSON.stringify
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
        if (Array.isArray(value)) return value.map((item) => canonicalize(item, seen));
        const sorted = {};
        for (const key of Object.keys(value).sort()) {
            sorted[key] = canonicalize(value[key], seen);
        }
        return sorted;
    } finally {
        seen.delete(value);
    }
}

// Issue #727: memoization cache for reused context objects. WeakMap keeps the
// keys weak, so an unreferenced context is garbage-collected without any
// retention; only objects that are actually reused across requests (e.g.
// DEFAULT_PROVIDER_LABELS) stay cached. Callers must treat a context as
// immutable once passed here (coalescing callers already do — the context
// defines request semantics and is read-only for the fetch).
const contextKeyCache = new WeakMap();

/**
 * Stable string key for a plain-object context (e.g. provider labels), so
 * semantically distinct contexts never share a coalescing key and equal
 * contexts always do — regardless of property insertion order (issue #683,
 * nested keys covered by issue #709). Non-object values (including undefined)
 * map to the empty string, keeping callers that pass no context on the legacy
 * shared-key behavior.
 *
 * Reused context objects are memoized (issue #727): the recursive
 * canonicalization from PR #717/#722 costs O(subtree), so repeated calls with
 * the same object identity are served from a WeakMap instead of being
 * re-canonicalized.
 *
 * @param {Record<string, unknown> | null | undefined} context
 * @returns {string}
 */
export function stableContextKey(context) {
    if (!context || typeof context !== "object") return "";
    const cached = contextKeyCache.get(context);
    if (cached !== undefined) return cached;
    const key = JSON.stringify(canonicalize(context));
    contextKeyCache.set(context, key);
    return key;
}

/**
 * single-flight.mjs -- Single-flight (request coalescing) wrapper.
 *
 * Neutral core module (issue #836): lives outside server/ so core modules
 * can import it without inverting the layering (core -> server). The
 * historical location server/single-flight.mjs re-exports this module.
 *
 * When multiple callers invoke the returned function concurrently, only one
 * actual invocation of the underlying async `fn` is launched. All concurrent
 * callers receive the same promise, coalescing N parallel upstream requests
 * into one (issue #640).
 *
 * Usage:
 *   const coalesced = singleFlight(async (a, b) => { ... });
 *   // 5 concurrent calls → 1 invocation of fn
 *   await Promise.all([coalesced(x,y), coalesced(x,y), ...]);
 *
 * The first caller's arguments are used for the shared invocation; subsequent
 * concurrent callers receive the same result. After the promise settles
 * (success or error), the slot is cleared so the next call starts fresh.
 *
 * Coalescing is tracked per key (issue #662): without a keyFn everything
 * shares one slot (legacy behavior); with a keyFn, calls whose keys differ
 * run independent flights so semantically different requests (e.g. a
 * refresh arriving while a fresh read is in flight) never merge.
 *
 * @template T
 * @param {(...args: any[]) => Promise<T>} fn -- async function to coalesce.
 * @param {(...args: any[]) => string} [keyFn] -- derives the coalescing key
 *     from the call arguments; defaults to a single shared key.
 * @returns {(...args: any[]) => Promise<T>} wrapped function with
 *     single-flight semantics.
 */
export function singleFlight(fn, keyFn = () => "") {
    const inflight = new Map();
    return function singleFlightFn(...args) {
        const key = keyFn(...args);
        if (inflight.has(key)) return inflight.get(key);
        const promise = fn(...args).finally(() => {
            if (inflight.get(key) === promise) inflight.delete(key);
        });
        inflight.set(key, promise);
        return promise;
    };
}

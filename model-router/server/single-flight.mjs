/**
 * server/single-flight.mjs -- Single-flight (request coalescing) wrapper.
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


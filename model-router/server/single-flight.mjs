/**
 * server/single-flight.mjs — Single-flight (request coalescing) wrapper.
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
 * @template T
 * @param {(...args: any[]) => Promise<T>} fn — async function to coalesce.
 * @returns {(...args: any[]) => Promise<T>} wrapped function with
 *     single-flight semantics.
 */
export function singleFlight(fn) {
    let inflight = null;
    return function singleFlightFn(...args) {
        if (inflight) return inflight;
        inflight = fn(...args).finally(() => { inflight = null; });
        return inflight;
    };
}


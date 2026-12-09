// Provider failover chains (issue #838): opt-in automatic retry onto the next
// configured model when a pinned provider answers 5xx or times out.
//
// This is a neutral core module (same layering rule as single-flight.mjs,
// issue #836): it imports only other core modules, never server/, so both the
// routing core and the loopback server can use it without inverting the
// dependency direction.
//
// Design rules (from the issue's acceptance criteria):
// - Failover is OPT-IN: an empty or absent `fallbackOrder` means no failover
//   and the original error propagates untouched.
// - Only 5xx statuses and timeout-shaped errors fail over. 4xx answers (and
//   every ClientError) are definitive: they are rethrown as-is, never hidden.
// - User-initiated aborts NEVER fail over (issue #853): when a caller
//   `AbortSignal` is passed and is aborted, the error propagates untouched —
//   retrying a provider right after the caller cancelled would do work the
//   user explicitly asked to stop. Only an AbortError WITHOUT an aborted
//   caller signal (a network-shaped abort) still fails over.
// - At most ONE retry: the pinned model plus the first alternate, full stop.
//   A second failure propagates the last error; nothing loops.
// - Never silent: `runWithFailover` resolves with `servedBy` (the model that
//   actually answered) and an `attempts` trail, so callers can report — in the
//   response body, headers or logs — which provider served the request.

import { ClientError } from "./errors.mjs";
import { singleFlight } from "../single-flight.mjs";

/** Error names that mean "the provider stalled", not "the provider refused". */
const TIMEOUT_ERROR_NAMES = new Set(["TimeoutError", "AbortError"]);

/** Node fetch/undici error codes that mean a stalled connection or deadline. */
const TIMEOUT_ERROR_CODES = new Set([
    "ETIMEDOUT",
    "ESOCKETTIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
]);

/**
 * Issue #838: whether an error from a provider call is worth failing over for.
 * True for 5xx HTTP statuses (`error.status` / `error.statusCode`, 500-599)
 * and timeout-shaped errors (TimeoutError/AbortError names, the timeout codes
 * above, or an explicit `error.timeout === true`). ClientError instances and
 * 4xx answers are definitive and never fail over; neither is an unclassed
 * error. This keeps the failover narrow: a misconfigured pin (4xx) must not
 * mask itself behind a silently different provider.
 *
 * Issue #853: an `AbortError` raised because the CALLER aborted (an aborted
 * `signal` was passed and is aborted) is user intent, not a provider fault:
 * it never fails over and propagates as-is. An AbortError without an aborted
 * caller signal (a network-shaped abort) still fails over.
 *
 * @param {unknown} error
 * @param {AbortSignal} [signal] - the caller's AbortSignal, when it passed one.
 * @returns {boolean}
 */
export function isFailoverableError(error, signal) {
    if (!error || typeof error !== "object") return false;
    if (error instanceof ClientError) return false;
    const err = /** @type {any} */ (error);
    const status = Number(err.status ?? err.statusCode);
    if (Number.isFinite(status) && status >= 500 && status <= 599) return true;
    if (err.timeout === true) return true;
    if (TIMEOUT_ERROR_NAMES.has(err.name)) {
        // User-initiated aborts are definitive: the caller cancelled on purpose.
        if (err.name === "AbortError" && signal && signal.aborted) return false;
        return true;
    }
    return TIMEOUT_ERROR_CODES.has(err.code);
}

/**
 * Issue #838: normalize a configured `fallbackOrder` into a clean chain of
 * model ids (trimmed, non-empty, deduplicated, first occurrence wins).
 * Anything that is not an array — or entries that are not non-empty strings —
 * is dropped, so a typo in routing.json degrades to "no failover" instead of
 * poisoning the chain.
 *
 * @param {unknown} value - the raw `fallbackOrder` from the router config.
 * @returns {string[]}
 */
export function parseFallbackOrder(value) {
    if (!Array.isArray(value)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of value) {
        if (typeof raw !== "string") continue;
        const id = raw.trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
    }
    return out;
}

/**
 * Issue #838: run one provider attempt and record its outcome. Never throws:
 * the caller decides whether the failure fails over or propagates.
 *
 * @param {(model: string) => Promise<any>} call
 * @param {string} model
 * @param {Array<{model: string; outcome: "ok" | "failed"; error?: unknown}>} attempts
 * @returns {Promise<{ok: boolean; result?: any; error?: unknown}>}
 */
async function attempt(call, model, attempts) {
    try {
        const result = await call(model);
        attempts.push({ model, outcome: "ok" });
        return { ok: true, result };
    } catch (error) {
        attempts.push({ model, outcome: "failed", error });
        return { ok: false, error };
    }
}

/**
 * Issue #838: execute a provider call with the opt-in failover chain.
 *
 * Tries the pinned `model` first. If it fails with a failoverable error
 * (5xx/timeout — see `isFailoverableError`) AND `fallbackOrder` names at
 * least one alternate different from the pin, the first alternate is tried
 * exactly once. Every other failure — 4xx, ClientError, unclassed errors, an
 * empty chain — rethrows the original error untouched.
 *
 * Issue #853: pass the caller's `signal` when the provider call honours it.
 * An aborted signal means the user cancelled: the error from the first
 * attempt propagates immediately and the alternate is never touched.
 *
 * The resolved value is transparent, never a silent switch:
 * `{ result, servedBy, fallbackUsed, attempts }` where `servedBy` is the model
 * that actually answered and `attempts` records every provider tried, in
 * order, with its outcome. Callers surface this in the response (header or
 * body) and/or logs so the user always knows who served the request.
 *
 * @param {Object} options
 * @param {(model: string) => Promise<any>} options.call - performs the provider
 *     request for one model id.
 * @param {string} options.model - the pinned model id.
 * @param {string[]} [options.fallbackOrder] - opt-in alternates (default empty
 *     = no failover).
 * @param {AbortSignal} [options.signal] - the caller's AbortSignal (issue
 *     #853). An aborted signal blocks the retry: the first attempt's error is
 *     rethrown as-is, whatever its shape.
 * @returns {Promise<{result: any; servedBy: string; fallbackUsed: boolean;
 *     attempts: Array<{model: string; outcome: "ok" | "failed"; error?: unknown}>}>}
 */
export async function runWithFailover({ call, model, fallbackOrder = [], signal }) {
    if (typeof call !== "function") {
        throw new TypeError("runWithFailover requires a `call` function.");
    }
    if (typeof model !== "string" || !model.trim()) {
        throw new TypeError("runWithFailover requires a pinned `model` id.");
    }
    const primary = model.trim();
    // At most one retry: the pin plus the FIRST alternate only (issue #838).
    const alternates = parseFallbackOrder(fallbackOrder).filter((id) => id !== primary);
    /** @type {Array<{model: string; outcome: "ok" | "failed"; error?: unknown}>} */
    const attempts = [];

    const first = await attempt(call, primary, attempts);
    if (first.ok) {
        return { result: first.result, servedBy: primary, fallbackUsed: false, attempts };
    }
    if (signal && signal.aborted) {
        // Issue #853: the user cancelled — propagate the abort, never retry.
        throw first.error;
    }
    if (!isFailoverableError(first.error, signal) || !alternates.length) {
        // 4xx / ClientError / empty chain: the pinned provider's answer stands.
        throw first.error;
    }

    const second = await attempt(call, alternates[0], attempts);
    if (second.ok) {
        return { result: second.result, servedBy: alternates[0], fallbackUsed: true, attempts };
    }
    // The one allowed retry also failed: propagate the LAST error. The attempts
    // trail (built above) still records both providers for the logs.
    throw second.error;
}

/**
 * Issue #838: failover runner whose per-provider calls are coalesced through
 * the single-flight wrapper (issue #836's neutral `singleFlight`): concurrent
 * requests that fail over onto the SAME provider share one upstream call
 * instead of stampeding it, and concurrent requests on the same pin share
 * their first attempt too.
 *
 * `run(model, fallbackOrder, signal)` has exactly the semantics of
 * `runWithFailover` (same resolution shape, same at-most-one retry, same
 * user-abort protection from issue #853, same transparency); only the call
 * coalescing differs.
 *
 * @param {Object} options
 * @param {(model: string) => Promise<any>} options.call - performs the provider
 *     request for one model id.
 * @returns {{ run: (model: string, fallbackOrder?: string[], signal?: AbortSignal) =>
 *     Promise<{result: any; servedBy: string; fallbackUsed: boolean;
 *     attempts: Array<{model: string; outcome: "ok" | "failed"; error?: unknown}>}> }}
 */
export function createFailoverRunner({ call }) {
    if (typeof call !== "function") {
        throw new TypeError("createFailoverRunner requires a `call` function.");
    }
    // One flight per model id: equal ids coalesce, distinct ids stay independent.
    const coalesced = singleFlight(async (model) => call(model), (model) => model);
    return {
        run(model, fallbackOrder = [], signal) {
            return runWithFailover({ call: coalesced, model, fallbackOrder, signal });
        },
    };
}

// Issue #919: optional latency probe that reorders the failover chain by
// measured provider latency (LiteLLM-router style) instead of relying only on
// the static fallbackOrder.
//
// Hard rules pinned here:
//   - Opt-in kill-switch, default OFF: `MODEL_ROUTER_LATENCY_PROBE=1` (the
//     only reader is readFlag from routing/env.mjs, #495). With the flag off
//     or without an injectable `ping`, orderFailoverByLatency returns the
//     static order untouched and nothing is recorded.
//   - Pure module: no HTTP, no disk I/O, no secrets. `ping`, the timeout
//     scheduler (`schedule`/`cancel`) and the clock (`now`) are injected, so
//     node:test pins everything with a fake clock and real timers never run.
//   - Never blocks the main response: a probe that times out or throws for a
//     model resolves to `null` (unprobed) and that model keeps its static
//     position — the static order is always the fallback.
//   - Measurements are recorded in the bounded latency snapshot of
//     failover-trail-store.mjs so server/failover-export.mjs (#891) can expose
//     them offline; nothing here is written to disk.

import { readFlag } from "./routing/env.mjs";
import { recordLatencySnapshot } from "./failover-trail-store.mjs";

/** Kill-switch environment variable name (default OFF, see routing/env.mjs). */
export const LATENCY_PROBE_ENV = "MODEL_ROUTER_LATENCY_PROBE";
/** Default per-model probe timeout in milliseconds. */
export const DEFAULT_LATENCY_PROBE_TIMEOUT_MS = 1500;

/** True only when the opt-in kill-switch is exactly "1" (read per call). */
export function latencyProbeEnabled() {
    return readFlag(LATENCY_PROBE_ENV);
}

/**
 * Measure the latency of one provider model. Resolves to a finite number of
 * milliseconds, or `null` when the probe times out or `ping` throws/rejects —
 * the curated static fallback for that model, never an exception.
 *
 * When `ping` resolves to a finite number >= 0 that value is used directly;
 * otherwise the elapsed `now() - start` is reported (fake-clock friendly).
 *
 * @param {(model: string) => (number | Promise<number>)} ping injected probe function
 * @param {string} model provider/model id to probe
 * @param {object} [options]
 * @param {number} [options.timeoutMs=DEFAULT_LATENCY_PROBE_TIMEOUT_MS] timeout budget
 * @param {(fn: () => void, ms: number) => unknown} [options.schedule] fake-clock seam for the timeout (default setTimeout)
 * @param {(handle: unknown) => void} [options.cancel] fake-clock seam to clear the timeout (default clearTimeout)
 * @param {() => number} [options.now=Date.now] clock source for elapsed measurement
 * @returns {Promise<number | null>} latency in ms, or null when unprobed
 */
export function probeLatency(ping, model, {
    timeoutMs = DEFAULT_LATENCY_PROBE_TIMEOUT_MS,
    schedule = (fn, ms) => setTimeout(fn, ms),
    cancel = (handle) => clearTimeout(handle),
    now = () => Date.now(),
} = {}) {
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (timer !== null) cancel(timer);
            resolve(value);
        };
        timer = schedule(() => finish(null), timeoutMs);
        const start = now();
        Promise.resolve()
            .then(() => ping(model))
            .then((measured) => {
                if (typeof measured === "number" && Number.isFinite(measured) && measured >= 0) {
                    finish(measured);
                    return;
                }
                const elapsed = now() - start;
                finish(Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null);
            })
            .catch(() => finish(null));
    });
}

/**
 * Pure ordering: probed models first sorted by ascending latency (stable —
 * ties keep the static order), then unprobed models in their original static
 * order. Malformed entries in the map are ignored.
 *
 * @param {string[]} staticOrder the configured fallbackOrder
 * @param {Map<string, number> | Record<string, number>} latencies measured latencies per model
 * @returns {string[]} the reordered (or untouched) failover order
 */
export function orderFailoverByLatency(staticOrder, latencies) {
    const order = Array.isArray(staticOrder) ? staticOrder : [];
    const map = latencies instanceof Map ? latencies : new Map(Object.entries(latencies ?? {}));
    const probed = [];
    const unprobed = [];
    order.forEach((model, index) => {
        const ms = map.get(model);
        if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
            probed.push({ model, ms, index });
        } else {
            unprobed.push({ model, index });
        }
    });
    probed.sort((a, b) => a.ms - b.ms || a.index - b.index);
    return [...probed, ...unprobed].map((entry) => entry.model);
}

/**
 * Run the opt-in probe over the failover chain and return the latency-ordered
 * order plus the measured latencies. With the kill-switch OFF (default), no
 * `ping`, or a non-array order, the static order is returned untouched and
 * nothing is recorded — the module never throws and never blocks indefinitely:
 * every model has a timeout budget and a static fallback.
 *
 * Successful measurements are recorded in the bounded latency snapshot
 * (failover-trail-store.mjs) so GET /failover/export can expose them.
 *
 * @param {string[]} staticOrder the configured fallbackOrder
 * @param {object} [options]
 * @param {(model: string) => (number | Promise<number>)} [options.ping] injected probe function; omitted → static order
 * @param {number} [options.timeoutMs] per-model timeout budget
 * @param {(fn: () => void, ms: number) => unknown} [options.schedule] fake-clock seam (see probeLatency)
 * @param {(handle: unknown) => void} [options.cancel] fake-clock seam (see probeLatency)
 * @param {() => number} [options.now] clock source (see probeLatency)
 * @param {boolean} [options.record=true] record the snapshot in the trail store
 * @returns {Promise<{ order: string[], latencies: Map<string, number> }>}
 */
export async function probeProviderLatencies(staticOrder, {
    ping,
    timeoutMs = DEFAULT_LATENCY_PROBE_TIMEOUT_MS,
    schedule,
    cancel,
    now,
    record = true,
} = {}) {
    const order = Array.isArray(staticOrder) ? staticOrder : [];
    if (!latencyProbeEnabled() || typeof ping !== "function" || order.length === 0) {
        return { order: [...order], latencies: new Map() };
    }
    const probeOptions = { timeoutMs, now };
    if (schedule) probeOptions.schedule = schedule;
    if (cancel) probeOptions.cancel = cancel;
    const latencies = new Map();
    const measured = await Promise.all(order.map(async (model) => {
        const ms = await probeLatency(ping, model, probeOptions);
        return [model, ms];
    }));
    for (const [model, ms] of measured) {
        if (typeof ms === "number") latencies.set(model, ms);
    }
    if (record && latencies.size > 0) {
        recordLatencySnapshot([...latencies].map(([model, latencyMs]) => ({ model, latencyMs })));
    }
    return { order: orderFailoverByLatency(order, latencies), latencies };
}

// Issue #919: opt-in latency probe for failover ordering (LiteLLM-router
// style). Pins the pure module (failover-latency.mjs) end to end with a fake
// clock — no real timers, no network:
//   1. kill-switch MODEL_ROUTER_LATENCY_PROBE default OFF → static order, no
//      recording;
//   2. probeLatency → measured latency, fake-clock elapsed measurement,
//      timeout and rejection both resolve to null (static fallback);
//   3. orderFailoverByLatency → probed models first by ascending latency
//      (stable ties), unprobed models keep their static position;
//   4. probeProviderLatencies → reordered order + bounded latency snapshot in
//      the trail store, surfaced by GET /failover/export (#891).
import assert from "node:assert/strict";
import * as module from "node:module";
import test, { afterEach } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";

if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const {
    LATENCY_PROBE_ENV,
    latencyProbeEnabled,
    probeLatency,
    orderFailoverByLatency,
    probeProviderLatencies,
} = await import("../failover-latency.mjs");
const { recordLatencySnapshot, failoverLatencySnapshot, resetFailoverTrailStore, setLatencyHistorySink } = await import("../failover-trail-store.mjs");
const { buildFailoverExport } = await import("../server/failover-export.mjs");

const savedFlag = process.env[LATENCY_PROBE_ENV];
function setFlag(value) {
    if (value === undefined) delete process.env[LATENCY_PROBE_ENV];
    else process.env[LATENCY_PROBE_ENV] = value;
}
afterEach(() => {
    setFlag(savedFlag);
    resetFailoverTrailStore();
});

// Fake clock: captures the timeout callback so tests fire it manually.
function fakeScheduler() {
    const pending = [];
    return {
        schedule: (fn) => { pending.push(fn); return pending.length; },
        cancel: (handle) => { pending[handle - 1] = null; },
        fireTimeout: () => { for (const fn of pending) if (fn) fn(); },
    };
}

// --- 1. Kill-switch ----------------------------------------------------------

test("kill-switch is default OFF and only \"1\" enables the probe", () => {
    setFlag(undefined);
    assert.equal(latencyProbeEnabled(), false);
    setFlag("0");
    assert.equal(latencyProbeEnabled(), false);
    setFlag("true");
    assert.equal(latencyProbeEnabled(), false);
    setFlag("1");
    assert.equal(latencyProbeEnabled(), true);
});

test("kill-switch OFF: static order returned untouched and nothing recorded", async () => {
    setFlag(undefined);
    resetFailoverTrailStore();
    const { order, latencies } = await probeProviderLatencies(["a", "b", "c"], {
        ping: () => 10,
    });
    assert.deepEqual(order, ["a", "b", "c"]);
    assert.equal(latencies.size, 0);
    assert.deepEqual(failoverLatencySnapshot(), []);
});

test("no ping function: static order returned untouched", async () => {
    setFlag("1");
    const { order, latencies } = await probeProviderLatencies(["a", "b"]);
    assert.deepEqual(order, ["a", "b"]);
    assert.equal(latencies.size, 0);
});

// --- 2. probeLatency ---------------------------------------------------------

test("probeLatency uses the number ping resolves with", async () => {
    assert.equal(await probeLatency(() => 42, "m"), 42);
});

test("probeLatency measures elapsed time with the injected clock", async () => {
    let clock = 100;
    const ms = await probeLatency(async () => undefined, "m", { now: () => { const v = clock; clock += 25; return v; } });
    assert.equal(ms, 25);
});

test("probeLatency timeout resolves to null and cancels the timer", async () => {
    const { schedule, cancel, fireTimeout } = fakeScheduler();
    let resolvePing;
    const ping = () => new Promise((resolve) => { resolvePing = resolve; });
    const promise = probeLatency(ping, "m", { timeoutMs: 50, schedule, cancel });
    fireTimeout();
    assert.equal(await promise, null);
    resolvePing(7); // late resolution must not change the outcome
    await new Promise((resolve) => { setImmediate(resolve); });
});

test("probeLatency rejection resolves to null (static fallback, never throws)", async () => {
    assert.equal(await probeLatency(() => { throw new Error("boom"); }, "m"), null);
    assert.equal(await probeLatency(async () => { throw new Error("boom"); }, "m"), null);
});

// --- 3. orderFailoverByLatency -----------------------------------------------

test("orderFailoverByLatency: probed first by ascending latency, stable ties, unprobed keep static order", () => {
    const order = orderFailoverByLatency(["a", "b", "c", "d"], new Map([["c", 5], ["a", 5], ["b", 30]]));
    // probed: b(30)? no — ascending: a(5,idx0), c(5,idx2), b(30) then unprobed d.
    assert.deepEqual(order, ["a", "c", "b", "d"]);
});

test("orderFailoverByLatency ignores malformed latency entries", () => {
    const order = orderFailoverByLatency(["a", "b"], new Map([["a", -1], ["b", "x"]]));
    assert.deepEqual(order, ["a", "b"]);
});

// --- 4. probeProviderLatencies + store + export -------------------------------

test("probeProviderLatencies reorders by latency, records the snapshot, and the export exposes it", async () => {
    setFlag("1");
    resetFailoverTrailStore();
    const { schedule, cancel } = fakeScheduler();
    const latenciesByModel = { slow: 90, fast: 10, mid: 50 };
    const { order, latencies } = await probeProviderLatencies(["slow", "mid", "fast"], {
        ping: (model) => Promise.resolve(latenciesByModel[model]),
        schedule,
        cancel,
    });
    assert.deepEqual(order, ["fast", "mid", "slow"]);
    assert.deepEqual([...latencies], [["slow", 90], ["mid", 50], ["fast", 10]]);
    assert.deepEqual(failoverLatencySnapshot(), [
        { model: "slow", latencyMs: 90 },
        { model: "mid", latencyMs: 50 },
        { model: "fast", latencyMs: 10 },
    ]);
    const payload = buildFailoverExport({ now: () => "2026-01-01T00:00:00.000Z" });
    assert.deepEqual(payload.latencies, failoverLatencySnapshot());
});

test("failed probes keep their static position and are not recorded", async () => {
    setFlag("1");
    resetFailoverTrailStore();
    const { order, latencies } = await probeProviderLatencies(["a", "b", "c"], {
        ping: (model) => (model === "b" ? Promise.resolve(5) : Promise.reject(new Error("boom"))),
    });
    // b is the only probed model → first; a/c keep their static relative order.
    assert.deepEqual(order, ["b", "a", "c"]);
    assert.deepEqual([...latencies], [["b", 5]]);
    assert.deepEqual(failoverLatencySnapshot(), [{ model: "b", latencyMs: 5 }]);
});

test("recordLatencySnapshot drops malformed entries and is bounded", () => {
    resetFailoverTrailStore();
    const many = Array.from({ length: 60 }, (_, i) => ({ model: `m${i}`, latencyMs: i }));
    const stored = recordLatencySnapshot([...many, { model: "", latencyMs: 1 }, { model: "x", latencyMs: -2 }, null]);
    assert.equal(stored.length, 50);
    assert.equal(stored[0].model, "m10");
    assert.equal(stored[49].model, "m59");
});

// --- 5. Issue #961: persistence sink seam ---------------------------------------

test("recordLatencySnapshot feeds the registered persistence sink with sanitized entries", () => {
    resetFailoverTrailStore();
    const received = [];
    setLatencyHistorySink((entries) => received.push(entries));
    recordLatencySnapshot([
        { model: "a/one", latencyMs: 12 },
        { model: "", latencyMs: 5 },
        { model: "b/two", latencyMs: -1 },
        null,
    ]);
    assert.equal(received.length, 1, "the sink runs once per probe recording");
    assert.deepEqual(received[0], [{ model: "a/one", latencyMs: 12 }], "only sanitized entries reach the sink");
    assert.notEqual(received[0], failoverLatencySnapshot(), "the sink receives fresh copies, not the live array");
});

test("a throwing persistence sink never breaks the in-memory recording", () => {
    resetFailoverTrailStore();
    setLatencyHistorySink(() => { throw new Error("disk on fire"); });
    const stored = recordLatencySnapshot([{ model: "a/one", latencyMs: 12 }]);
    assert.deepEqual(stored, [{ model: "a/one", latencyMs: 12 }], "the snapshot survives the sink failure");
});

test("resetFailoverTrailStore clears the persistence sink so tests never leak it", () => {
    resetFailoverTrailStore();
    let calls = 0;
    setLatencyHistorySink(() => { calls += 1; });
    resetFailoverTrailStore();
    recordLatencySnapshot([{ model: "a/one", latencyMs: 12 }]);
    assert.equal(calls, 0, "the sink must be gone after a reset");
});

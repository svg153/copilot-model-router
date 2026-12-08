import assert from "node:assert/strict";
import test from "node:test";
import { singleFlight, stableContextKey } from "../server/single-flight.mjs";

test("singleFlight: 5 concurrent calls → 1 upstream fetch (counter via seam)", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        // Small delay to guarantee that all 5 callers arrive while one is in-flight
        await new Promise((resolve) => { setTimeout(resolve, 50); });
        return { ok: true };
    };
    const coalesced = singleFlight(upstream);

    // Fire 5 concurrent calls and collect results
    const results = await Promise.all([
        coalesced(),
        coalesced(),
        coalesced(),
        coalesced(),
        coalesced(),
    ]);

    // Only one invocation of the underlying function
    assert.equal(callCount, 1, "singleFlight must coalesce concurrent calls into one");
    // All callers receive the same resolved value
    assert.equal(results.length, 5);
    for (const r of results) {
        assert.deepEqual(r, { ok: true });
    }
    // All results share the same object reference (same promise resolution)
    assert.equal(results[0], results[1]);
    assert.equal(results[1], results[2]);
});

test("singleFlight: concurrent calls receive same promise reference", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        return callCount;
    };
    const coalesced = singleFlight(upstream);

    // Fire 3 concurrent calls and collect results
    const results = await Promise.all([coalesced(), coalesced(), coalesced()]);

    // All must resolve to the same value
    for (const r of results) {
        assert.equal(r, 1);
    }
    assert.equal(callCount, 1);
});

test("singleFlight: clears slot on success so next call runs independently", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        return callCount;
    };
    const coalesced = singleFlight(upstream);

    // First batch: concurrent calls
    await Promise.all([coalesced(), coalesced()]);
    assert.equal(callCount, 1);

    // Second batch: sequential call — should trigger a new fetch
    const r2 = await coalesced();
    assert.equal(r2, 2, "second call must trigger a new invocation");
    assert.equal(callCount, 2);
});

test("singleFlight: clears slot on error so next call retries", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        throw new Error("simulated upstream failure");
    };
    const coalesced = singleFlight(upstream);

    const err1 = await coalesced().catch((e) => e);
    assert.ok(err1 instanceof Error);
    assert.equal(callCount, 1);

    // After settlement (error), the slot is cleared.
    const err2 = await coalesced().catch((e) => e);
    assert.ok(err2 instanceof Error);
    assert.equal(callCount, 2, "after error, next call must start a new fetch");
});

test("singleFlight: concurrent errors all get the same error", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        throw new TypeError("network error");
    };
    const coalesced = singleFlight(upstream);

    const errors = await Promise.allSettled([
        coalesced(), coalesced(), coalesced(),
    ]).then((results) => results.map((r) => r.reason));

    assert.equal(callCount, 1);
    assert.equal(errors.length, 3);
    assert.ok(errors[0] instanceof TypeError);
    // All errors share the same rejection value (same promise)
    assert.strictEqual(errors[0], errors[1]);
    assert.strictEqual(errors[1], errors[2]);
});

test("singleFlight: passes arguments to the underlying function", async () => {
    let callCount = 0;
    let receivedArgs = null;
    const upstream = async (a, b) => {
        callCount++;
        receivedArgs = [a, b];
        return { a, b };
    };
    const coalesced = singleFlight(upstream);

    const result = await coalesced("x", 42);
    assert.equal(callCount, 1);
    assert.deepEqual(receivedArgs, ["x", 42]);
    assert.deepEqual(result, { a: "x", b: 42 });
});

test("singleFlight: sequential calls are not affected", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        return callCount;
    };
    const coalesced = singleFlight(upstream);

    const r1 = await coalesced();
    const r2 = await coalesced();
    const r3 = await coalesced();

    // Sequential: each call triggers a new fetch
    assert.equal(r1, 1);
    assert.equal(r2, 2);
    assert.equal(r3, 3);
    assert.equal(callCount, 3);
});

// Issue #662: the coalescing key must include the refresh semantics, so a
// refresh never merges into a fresh (stale) read that is already in flight.
test("singleFlight: refresh concurrent with a fresh read forces a re-fetch (no coalesce into stale flight)", async () => {
    const seen = [];
    const upstream = async (refresh) => {
        seen.push(refresh);
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        return { refresh };
    };
    const coalesced = singleFlight(upstream, (refresh) => (refresh ? "refresh" : "fresh"));

    // Fresh read starts first; the refresh arrives while it is still in flight.
    const freshPromise = coalesced(false);
    const refreshPromise = coalesced(true);

    const [fresh, refreshed] = await Promise.all([freshPromise, refreshPromise]);

    // The refresh must NOT have been absorbed by the fresh flight.
    assert.equal(seen.length, 2, "refresh must trigger its own fetch, not coalesce into the fresh read");
    assert.deepEqual(seen.sort(), [false, true]);
    assert.deepEqual(fresh, { refresh: false });
    assert.deepEqual(refreshed, { refresh: true });
});

test("singleFlight: two simultaneous refreshes coalesce into one flight", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        return callCount;
    };
    const coalesced = singleFlight(async () => upstream(), (refresh) => (refresh ? "refresh" : "fresh"));

    const results = await Promise.all([coalesced(true), coalesced(true)]);

    assert.equal(callCount, 1, "simultaneous refreshes must share one upstream fetch");
    assert.equal(results[0], results[1]);
});

test("singleFlight: two simultaneous fresh reads coalesce into one flight", async () => {
    let callCount = 0;
    const upstream = async () => {
        callCount++;
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        return callCount;
    };
    const coalesced = singleFlight(async () => upstream(), (refresh) => (refresh ? "refresh" : "fresh"));

    const results = await Promise.all([coalesced(false), coalesced(false)]);

    assert.equal(callCount, 1);
    assert.equal(results[0], results[1]);
});

// Issue #683: provider-label context is part of the coalescing key, so calls
// for the same model with different labels never share one flight.
test("stableContextKey: equal contexts with different insertion order produce equal keys", () => {
    const a = { copilot: "GitHub Copilot", external: "BYOK" };
    const b = { external: "BYOK", copilot: "GitHub Copilot" };
    assert.equal(stableContextKey(a), stableContextKey(b));
});

test("stableContextKey: distinct contexts produce distinct keys; no context maps to empty string", () => {
    assert.notEqual(stableContextKey({ copilot: "GitHub Copilot" }), stableContextKey({ copilot: "Other" }));
    assert.equal(stableContextKey(undefined), "");
    assert.equal(stableContextKey(null), "");
});

test("singleFlight: same model with different provider labels runs two separate flights", async () => {
    const seen = [];
    const upstream = async (model, labels) => {
        seen.push({ model, label: labels.copilot });
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        return { model, label: labels.copilot };
    };
    const coalesced = singleFlight(
        upstream,
        (model, labels) => `${model}|${stableContextKey(labels)}`
    );

    const labelsA = { copilot: "GitHub Copilot" };
    const labelsB = { copilot: "Contoso Provider" };

    const [resultA, resultB] = await Promise.all([
        coalesced("claude-sonnet-4.5", labelsA),
        coalesced("claude-sonnet-4.5", labelsB),
    ]);

    assert.equal(seen.length, 2, "different label contexts must not coalesce");
    assert.deepEqual(resultA.label, "GitHub Copilot");
    assert.deepEqual(resultB.label, "Contoso Provider");
    assert.notStrictEqual(resultA, resultB);
});

test("singleFlight: same model with same provider labels coalesces into one flight", async () => {
    let callCount = 0;
    const upstream = async (model, labels) => {
        callCount++;
        await new Promise((resolve) => { setTimeout(resolve, 30); });
        return { model, label: labels.copilot };
    };
    const coalesced = singleFlight(
        upstream,
        (model, labels) => `${model}|${stableContextKey(labels)}`
    );

    const results = await Promise.all([
        coalesced("claude-sonnet-4.5", { copilot: "GitHub Copilot" }),
        coalesced("claude-sonnet-4.5", { copilot: "GitHub Copilot" }),
    ]);

    assert.equal(callCount, 1, "identical label contexts must coalesce (legacy behavior preserved)");
    assert.strictEqual(results[0], results[1]);
});

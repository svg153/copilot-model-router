// Issue #961: disk-backed latency-probe sample history
// (persistence/latency-history-store.mjs). Pins, with a throwaway temp file
// and no network/timers:
//   1. resolveLatencyHistoryMaxSamples: default 500, positive override wins,
//      MODEL_ROUTER_LATENCY_HISTORY_MAX parsed per call (invalid → default);
//   2. record(): sanitization whitelist + FIFO rotation past the cap;
//   3. durability: flush() writes { version: 1, samples: [...] } atomically
//      and a fresh store's restore() re-seeds the ring (survives restart);
//   4. corrupt file → quarantined to .corrupt, ring starts empty;
//   5. bloated or tampered files are capped/dropped on restore;
//   6. best effort: an unwritable target never throws out of record().
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const dir = await mkdtemp(join(tmpdir(), "model-router-961-latency-"));
after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
});

const { createLatencyHistoryStore, resolveLatencyHistoryMaxSamples, LATENCY_HISTORY_MAX_SAMPLES } =
    await import("../persistence/latency-history-store.mjs");

const savedMax = process.env.MODEL_ROUTER_LATENCY_HISTORY_MAX;
function setMax(value) {
    if (value === undefined) delete process.env.MODEL_ROUTER_LATENCY_HISTORY_MAX;
    else process.env.MODEL_ROUTER_LATENCY_HISTORY_MAX = value;
}
after(() => setMax(savedMax));

/** Swallows the best-effort console warnings so test output stays clean. */
async function quiet(fn) {
    const original = console.warn;
    console.warn = () => {};
    try {
        return await fn();
    } finally {
        console.warn = original;
    }
}

// --- 1. Cap resolution ---------------------------------------------------------

test("resolveLatencyHistoryMaxSamples: default 500, override wins, env parsed, invalid falls back", () => {
    setMax(undefined);
    assert.equal(resolveLatencyHistoryMaxSamples(), LATENCY_HISTORY_MAX_SAMPLES);
    assert.equal(resolveLatencyHistoryMaxSamples(7), 7, "a positive integer override wins over the env");
    setMax("42");
    assert.equal(resolveLatencyHistoryMaxSamples(), 42);
    setMax("0");
    assert.equal(resolveLatencyHistoryMaxSamples(), LATENCY_HISTORY_MAX_SAMPLES, "non-positive falls back with a warning");
    setMax("junk");
    assert.equal(resolveLatencyHistoryMaxSamples(), LATENCY_HISTORY_MAX_SAMPLES);
    setMax(undefined);
});

// --- 2. Record: sanitization + FIFO rotation --------------------------------------

test("record: sanitizes entries and rotates the ring FIFO past the cap", async () => {
    await quiet(async () => {
        const file = join(dir, "ring.json");
        const store = createLatencyHistoryStore({ max: 3, file, now: () => "2026-01-01T00:00:00.000Z" });
        const kept = store.record([
            { model: "a/one", latencyMs: 10 },
            { model: "", latencyMs: 5 },
            { model: "b/two", latencyMs: -1 },
            { model: "c/three", latencyMs: 30 },
            { model: "d/four", latencyMs: 40 },
            null,
        ]);
        assert.equal(kept, 3, "malformed entries are dropped, not counted");
        assert.deepEqual(store.snapshot(), [
            { at: "2026-01-01T00:00:00.000Z", model: "a/one", latencyMs: 10 },
            { at: "2026-01-01T00:00:00.000Z", model: "c/three", latencyMs: 30 },
            { at: "2026-01-01T00:00:00.000Z", model: "d/four", latencyMs: 40 },
        ]);
        await store.flush();
    });
});

test("snapshot hands out fresh copies: mutating them cannot corrupt the live ring", async () => {
    const file = join(dir, "copies.json");
    const store = createLatencyHistoryStore({ max: 5, file });
    store.record([{ model: "a/one", latencyMs: 10 }]);
    const snap = store.snapshot();
    snap[0].model = "tampered";
    snap.push({ model: "injected", latencyMs: 1 });
    assert.equal(store.size(), 1);
    assert.equal(store.snapshot()[0].model, "a/one");
});

// --- 3. Durability: persist + restore (survives restart) --------------------------

test("record + flush persists the ring; a fresh store's restore re-seeds it (restart contract)", async () => {
    const file = join(dir, "restart.json");
    const first = createLatencyHistoryStore({ max: 10, file, now: () => "2026-01-01T00:00:00.000Z" });
    first.record([
        { model: "a/one", latencyMs: 10 },
        { model: "b/two", latencyMs: 20 },
    ]);
    await first.flush();
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.samples.length, 2);

    const second = createLatencyHistoryStore({ max: 10, file });
    assert.equal(await second.restore(), 2, "the samples survive the restart");
    assert.deepEqual(second.snapshot(), onDisk.samples);
});

// --- 4. Corrupt file quarantine ----------------------------------------------------

test("corrupt file is quarantined to .corrupt and the ring starts empty", async () => {
    const file = join(dir, "corrupt.json");
    await writeFile(file, "{ this is not json", "utf8");
    const store = createLatencyHistoryStore({ max: 10, file });
    assert.equal(await quiet(() => store.restore()), 0);
    assert.equal(store.size(), 0);
    const quarantined = await readFile(`${file}.corrupt`, "utf8");
    assert.equal(quarantined, "{ this is not json", "the corrupt bytes are preserved for inspection");
});

test("restore drops malformed samples inside an otherwise valid file and caps a bloated ring", async () => {
    const file = join(dir, "bloated.json");
    await writeFile(file, JSON.stringify({
        version: 1,
        samples: [
            { at: "2026-01-01T00:00:00.000Z", model: "a/one", latencyMs: 10, raw: "provider junk must be dropped" },
            { model: "", latencyMs: 5 },
            { model: "b/two", latencyMs: "x" },
            ...Array.from({ length: 20 }, (_, i) => ({ at: "2026-01-01T00:00:00.000Z", model: `m${i}`, latencyMs: i })),
        ],
    }), "utf8");
    const store = createLatencyHistoryStore({ max: 5, file });
    const kept = await store.restore();
    assert.equal(store.size(), 5, "the ring is capped after seeding");
    assert.equal(kept, 5, "tampered fields and invalid samples never reach the ring");
    assert.ok(store.snapshot().every((s) => Object.keys(s).sort().join(",") === "at,latencyMs,model"));
});

// --- 5. Best effort -----------------------------------------------------------------

test("an unwritable target never throws out of record(): the ring keeps working", async () => {
    const file = join(dir, "missing-dir", "nested", "ring.json");
    const store = createLatencyHistoryStore({ max: 10, file });
    await quiet(async () => {
        store.record([{ model: "a/one", latencyMs: 10 }]);
        await store.flush();
    });
    assert.equal(store.size(), 1, "the in-memory ring survives the persist failure");
});

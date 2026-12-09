// Issue #877: unit tests for the pure failover-trail contract module
// (renderer/failover-trail.mjs) plus guards that the canvas actually wires
// the trail through BOOT and the routing tab. Without the #877 change every
// assertion below fails (the module does not exist and the canvas has no
// failover trail surface).
import { test } from "node:test";
import assert from "node:assert/strict";

const { FAIL_OVER_TRAIL_NA, normalizeFailoverTrail, failoverTrailRows, formatFailoverTrail } =
    await import("../renderer/failover-trail.mjs");
const { CLIENT_ROUTING } = await import("../renderer/client-routing.mjs");
const { renderHtml } = await import("../renderer/index.mjs");
const { FIXTURE } = await import("./fixtures/renderer-state.mjs");

test("normalize: non-objects collapse to all-null (rendered as n/a)", () => {
    for (const raw of [null, undefined, "x", 42, [], true]) {
        assert.deepEqual(normalizeFailoverTrail(raw), { servedBy: null, fallbackUsed: null, attempts: null });
    }
});

test("normalize: router-decide shape passes servedBy/fallbackUsed through", () => {
    const out = normalizeFailoverTrail({ servedBy: "custom/sonnet", fallbackUsed: true });
    assert.deepEqual(out, { servedBy: "custom/sonnet", fallbackUsed: true, attempts: null });
});

test("normalize: servedBy must be a non-empty string, fallbackUsed only a real boolean", () => {
    assert.equal(normalizeFailoverTrail({ servedBy: "", fallbackUsed: "yes" }).servedBy, null);
    assert.equal(normalizeFailoverTrail({ servedBy: 7, fallbackUsed: 1 }).fallbackUsed, null);
    assert.equal(normalizeFailoverTrail({ servedBy: " custom/sonnet " }).servedBy, "custom/sonnet");
});

test("normalize: attempts keep only model+outcome; error and junk are dropped", () => {
    const out = normalizeFailoverTrail({
        servedBy: "b",
        fallbackUsed: true,
        attempts: [
            { model: "a", outcome: "failed", error: "Bearer sk-secret-token leaked here" },
            { model: "b", outcome: "ok" },
            { model: "", outcome: "ok" },
            { model: "c" },
            "junk",
            null,
        ],
    });
    assert.deepEqual(out.attempts, [
        { model: "a", outcome: "failed" },
        { model: "b", outcome: "ok" },
    ]);
    assert.ok(!JSON.stringify(out).includes("sk-secret-token"), "raw error text must never survive");
});

test("normalize: an empty or all-junk attempts array collapses to null", () => {
    assert.equal(normalizeFailoverTrail({ attempts: [] }).attempts, null);
    assert.equal(normalizeFailoverTrail({ attempts: [{ model: "x" }] }).attempts, null);
});

test("rows: ES labels, sí/no booleans, n/a placeholders, attempts joined", () => {
    const rows = failoverTrailRows({ servedBy: "a", fallbackUsed: false, attempts: [{ model: "a", outcome: "failed" }, { model: "b", outcome: "ok" }] });
    assert.deepEqual(rows, [
        ["Servido por", "a"],
        ["Fallback usado", "no"],
        ["Intentos", "a: failed, b: ok"],
    ]);
});

test("rows: EN labels and nulls render as n/a without breaking the layout", () => {
    assert.deepEqual(failoverTrailRows(null, "en"), [
        ["Served by", FAIL_OVER_TRAIL_NA],
        ["Fallback used", FAIL_OVER_TRAIL_NA],
        ["Attempts", FAIL_OVER_TRAIL_NA],
    ]);
    assert.equal(failoverTrailRows({ fallbackUsed: true }, "en")[1][1], "yes");
});

test("format: one-line summary uses the same sanitized rows", () => {
    assert.equal(
        formatFailoverTrail({ servedBy: "a", fallbackUsed: true, attempts: [{ model: "a", outcome: "failed" }] }),
        "Servido por: a · Fallback usado: sí · Intentos: a: failed",
    );
    assert.equal(formatFailoverTrail(undefined), "Servido por: n/a · Fallback usado: n/a · Intentos: n/a");
});

test("canvas wiring: the routing tab renders the trail with el()/textContent only", () => {
    assert.ok(CLIENT_ROUTING.includes("renderFailoverTrail"), "client-routing lost renderFailoverTrail");
    assert.ok(CLIENT_ROUTING.includes('defs("failoverTrail"'), "the trail section is not rendered via defs()");
    assert.ok(!/\.innerHTML\s*=/.test(CLIENT_ROUTING), "an innerHTML sink reappeared in client-routing");
});

test("BOOT carries failoverTrail: the fixture value when provided, null otherwise", () => {
    const withTrail = renderHtml({ ...FIXTURE, failoverTrail: { servedBy: "custom/sonnet", fallbackUsed: true } });
    assert.ok(withTrail.includes('"failoverTrail":{"servedBy":"custom/sonnet","fallbackUsed":true}'), "the trail is missing from BOOT");
    const withoutTrail = renderHtml(FIXTURE);
    assert.ok(withoutTrail.includes('"failoverTrail":null'), "the default BOOT trail must be null");
});

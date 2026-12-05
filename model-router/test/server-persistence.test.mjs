// Issue #305: focused integration tests for server/persistence.mjs.
//
// createPersistence owns the curated post-persist degradation flow (issue #120):
// once routing.json is on disk, a failure in a follow-up step (subagent-settings
// push, SSE broadcast) must degrade — never throw — and be recorded machine-
// locally. It is exercised with an injected broadcast and applySubagentSettings,
// so no HTTP server or socket is needed; the real routing.mjs reads a throwaway
// COPILOT_HOME for the loadRouting / routingRevision / routersUndoDepth calls.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-305-persist-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const { createPersistence, degradedWarning } = await import("../server/persistence.mjs");

let logged;
before(() => {
    logged = [];
});
after(async () => {
    await removeTempDir(home);
});

function harness({ broadcast, applySubagentSettings } = {}) {
    const entry = { clients: new Set(), heartbeats: new Map(), token: "t" };
    const broadcasts = [];
    const p = createPersistence({
        entry,
        reportUnexpected: (error) => logged.push(error),
        broadcast: broadcast ?? ((e, routing, revision, undos) => broadcasts.push({ routing, revision, undos })),
        applySubagentSettings: applySubagentSettings ?? (async () => true),
    });
    return { p, entry, broadcasts };
}

test("notifyAfterPersist succeeds: applied true, no warning, one broadcast", async () => {
    const { p, broadcasts } = harness();
    const out = await p.notifyAfterPersist({ endpoint: "/routing", routing: { roles: {} }, revision: "rev1" });
    assert.deepEqual(out, { applied: true, warning: "", warningCode: "" });
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].revision, "rev1");
    assert.equal(logged.length, 0);
});

test("a failing applySubagentSettings degrades (not 500) and is recorded", async () => {
    const { p } = harness({ applySubagentSettings: async () => { throw new RangeError("raw internal detail"); } });
    const out = await p.notifyAfterPersist({ endpoint: "/routing", routing: {}, revision: "rev" });
    assert.equal(out.applied, false);
    assert.equal(out.warningCode, "applySubagentSettings");
    assert.equal(out.warning, degradedWarning("applySubagentSettings"));
    assert.deepEqual(p.degraded.map((d) => d.step), ["applySubagentSettings"]);
    assert.equal(logged.length, 1, "the detail reaches the machine-local logger only");
});

test("a failing broadcast degrades with its own code", async () => {
    const { p } = harness({ broadcast: () => { throw new Error("socket gone"); } });
    const out = await p.notifyAfterPersist({ endpoint: "/routing", routing: {}, revision: "rev" });
    assert.equal(out.applied, true, "settings still applied even though the push failed");
    assert.equal(out.warningCode, "broadcastRouting");
    assert.deepEqual(p.degraded.map((d) => d.step), ["broadcastRouting"]);
});

test("when both steps fail the first code wins but both are recorded", async () => {
    const { p } = harness({
        applySubagentSettings: async () => { throw new Error("a"); },
        broadcast: () => { throw new Error("b"); },
    });
    const out = await p.notifyAfterPersist({ endpoint: "/routing", routing: {}, revision: "rev" });
    assert.equal(out.warningCode, "applySubagentSettings");
    assert.deepEqual(p.degraded.map((d) => d.step), ["applySubagentSettings", "broadcastRouting"]);
});

test("degraded records are sanitized: no raw error text leaks", async () => {
    const { p } = harness({ applySubagentSettings: async () => { throw new Error("C:\\Users\\secret\\path leak"); } });
    await p.notifyAfterPersist({ endpoint: "/routing", routing: {}, revision: "rev" });
    const [record] = p.degraded;
    assert.deepEqual(Object.keys(record).sort(), ["at", "endpoint", "step"]);
    assert.equal(record.endpoint, "/routing");
    assert.equal(record.step, "applySubagentSettings");
    assert.doesNotMatch(JSON.stringify(record), /secret|leak|Users/);
});

test("recordDegraded bounds the history to the latest 25 events", () => {
    const { p } = harness();
    for (let i = 0; i < 30; i += 1) p.recordDegraded({ endpoint: "/routing", step: "x", error: new Error(String(i)) });
    assert.equal(p.degraded.length, 25);
    assert.equal(p.degraded[0].step, "x");
});

test("withDegraded merges the recorded events into the diagnostics object", () => {
    const { p } = harness();
    p.recordDegraded({ endpoint: "/reset", step: "broadcastRouting", error: new Error("boom") });
    const merged = p.withDegraded({ providers: [{ id: "custom" }] });
    assert.equal(merged.providers.length, 1);
    assert.deepEqual(merged.degraded.map((d) => d.endpoint), ["/reset"]);
});

test("broadcastRoutersDepth echoes the current routing with the new depth", async () => {
    const { p, broadcasts } = harness();
    await p.broadcastRoutersDepth(3);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].undos, 3);
    assert.ok(broadcasts[0].routing.roles, "the unchanged routing is echoed back");
    assert.match(broadcasts[0].revision, /^[0-9a-f]{16}$/);
});

test("broadcastRoutersDepth degrades (endpoint routers) when the push throws", async () => {
    const { p } = harness({ broadcast: () => { throw new Error("dead"); } });
    await p.broadcastRoutersDepth(1);
    assert.deepEqual(p.degraded.map((d) => [d.endpoint, d.step]), [["routers", "broadcastRouting"]]);
});

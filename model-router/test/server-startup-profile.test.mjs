// Issue #309: startup profiling must not break the boot path, and the boot
// must stay comfortably inside the 500 ms budget the issue mentions.
//
// CI-safety note (round 15 grill): the perf assertion below deliberately uses
// a LOOSE absolute ceiling (5 s). The original 500 ms budget is printed as
// information instead of being enforced — on shared CI runners a cold node:*
// import (node:crypto through server/http.mjs) alone can exceed it, and a
// threshold that flakes was worse than no threshold. Measured baseline on the
// dev box: startServer ≈ 2–5 ms warm, whole boot (process → listen) ≈ 60–90 ms.
// The strict comparison lives in scripts/profile-server-startup.mjs, meant to
// be run on demand, not in CI.
//
// Isolation follows server-startup-reconcile.test.mjs: throwaway COPILOT_HOME,
// real loopback server on port 0, clean shutdown via suite-helpers.

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-309-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({ version: 1, roles: {}, subagents: { agents: {} } })
);

const { startServer } = await import("../server.mjs");

const stubCatalog = { providers: [], source: "fallback", fetchedAt: "2026-12-05T00:00:00.000Z" };

async function boot() {
    return startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
        logError: () => {},
    });
}

/** Capture stderr lines written during fn(); the profiler emits there. */
async function captureStderr(fn) {
    const lines = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => {
        lines.push(String(chunk));
        return original(chunk, ...rest);
    };
    try {
        await fn();
    } finally {
        process.stderr.write = original;
    }
    return lines;
}

const servers = [];
after(async () => {
    for (const entry of servers) await closeServer(entry);
    delete process.env.COPILOT_ROUTER_PROFILE_STARTUP;
    await removeTempDir(home);
});

test("profiling mode boots, serves and shuts down cleanly (issue #309)", async () => {
    process.env.COPILOT_ROUTER_PROFILE_STARTUP = "1";
    let entry;
    const lines = await captureStderr(async () => {
        entry = await boot();
        servers.push(entry);
        const routing = await fetch(`${entry.url}routing`);
        assert.equal(routing.status, 200);
        // GET / forces the deferred renderer import (#309 lazy-load): profiling
        // must not change what the index route returns.
        const index = await fetch(entry.url);
        assert.equal(index.status, 200);
        assert.match(await index.text(), /<!doctype html>/i);
    });
    const joined = lines.join("");
    for (const stage of ["startServer", "token-minted", "handler-wired", "server-configured", "reconciled", "listening", "first-request"]) {
        assert.ok(joined.includes(`startup profile: ${stage} `), `missing profile stage: ${stage}`);
    }
    assert.match(joined, /listening total=[\d.]+ms delta=[\d.]+ms/);
});

test("no profile output when the flag is off", async () => {
    delete process.env.COPILOT_ROUTER_PROFILE_STARTUP;
    let entry;
    const lines = await captureStderr(async () => {
        entry = await boot();
        servers.push(entry);
        const res = await fetch(`${entry.url}routing`);
        assert.equal(res.status, 200);
    });
    assert.ok(!lines.some((l) => l.includes("startup profile:")), "profiler leaked output with the flag off");
});

test("boot stays under a CI-safe ceiling and the budget is reported", async () => {
    // Loose by design; see the header. A catastrophic import regression (a
    // heavy module added to the boot graph) is what this catches.
    const STARTUP_CEILING_MS = 5000;
    const samples = [];
    for (let i = 0; i < 3; i += 1) {
        const t = performance.now();
        const entry = await boot();
        samples.push(performance.now() - t);
        servers.push(entry);
    }
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    console.log(`issue #309 boot time (median of 3): ${median.toFixed(1)}ms (500ms budget, ${median <= 500 ? "within" : "OVER"}; ceiling ${STARTUP_CEILING_MS}ms)`);
    assert.ok(median < STARTUP_CEILING_MS, `startServer median ${median.toFixed(1)}ms exceeded the ${STARTUP_CEILING_MS}ms CI ceiling`);
});

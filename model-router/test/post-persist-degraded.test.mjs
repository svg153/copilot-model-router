// Issue #120: after routing.json is persisted, a failure in a post-persist step
// (subagent-settings push or the SSE broadcast) must NOT answer 500. The write is
// already real, so the canvas has to learn the new revision: the old behavior left
// it on a stale fingerprint and its retry hit a spurious 412. These handlers now
// degrade to a 200 that carries the fresh revision, a curated warning, and a note
// recorded in the routing diagnostics. Pre-persist errors (validation, ClientError,
// optimistic-concurrency 412) keep their exact previous behavior.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

// Isolation before the import so routing.mjs resolves ARTIFACT_DIR to a throwaway dir.
const home = await mkdtemp(join(tmpdir(), "model-router-120-"));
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

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");

const LEAK = "ENOENT: open 'C:\\Users\\tester\\private\\secret.json' (raw internal failure)";

const stubCatalog = {
    providers: [
        {
            id: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

let settingsFail = false;
let broadcastFail = false;
const logged = [];
let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => {
            if (settingsFail) throw new RangeError(LEAK);
            return true;
        },
        // Injected so a broadcast failure is testable without an SSE client.
        broadcast: () => {
            if (broadcastFail) throw new TypeError(LEAK);
        },
        logError: (error) => {
            logged.push(error);
        },
    });
});

after(async () => {
    entry.server.closeAllConnections?.();
    await new Promise((resolve) => entry.server.close(resolve));
    await rm(home, { recursive: true, force: true });
});

const base = () => entry.url;

async function post(path, body) {
    const res = await fetch(`${base()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    return { res, text, body: text ? JSON.parse(text) : null };
}

function assertNoLeak(text) {
    assert.ok(!text.includes(LEAK), "raw internal message leaked to the client");
    assert.doesNotMatch(text, /[A-Za-z]:[\\/]/, "a filesystem path leaked to the client");
    assert.doesNotMatch(text, /node:internal|\.mjs:\d+|\\n\s*at\s/, "a stack trace leaked to the client");
    assert.doesNotMatch(text, /ENOENT|RangeError|TypeError/, "an error class or errno leaked to the client");
}

test("POST /routing: save-ok + apply-fail degrades to 200 with the new revision (never 500)", async () => {
    logged.length = 0;
    settingsFail = true;
    try {
        const out = await post("routing", { roles: { plan: { model: "custom/flash" } } });
        assert.equal(out.res.status, 200);
        assert.equal(out.body.applied, false);
        assert.ok(out.body.warning, "a warning note is returned");
        // Issue #142: the server ships a stable code next to the ES fallback so
        // the client can translate; the ES text itself stays for old canvases.
        assert.equal(out.body.warningCode, "applySubagentSettings", "an apply failure carries a stable i18n code");
        assertNoLeak(out.text);
        // The write actually landed and the response carries the matching revision.
        const onDisk = await routing.routingRevision();
        assert.equal(out.body.revision, onDisk, "the 200 carries the freshly persisted revision");
        assert.equal(out.body.routing.roles.plan.model, "custom/flash");
        // The failure is recorded for the diagnostics panel and the log channel.
        assert.equal(logged.length, 1);
        assert.ok(logged[0] instanceof RangeError);
        const diag = await (await fetch(`${base()}catalog`)).json();
        const last = diag.diagnostics.degraded.at(-1);
        assert.equal(last.step, "applySubagentSettings");
        assertNoLeak(JSON.stringify(diag));
    } finally {
        settingsFail = false;
    }
});

test("the degraded 200 revision prevents the spurious 412 on the next save", async () => {
    // Save with the revision the degraded response handed back: it must match disk
    // (no 412), because the server persisted before the step failed.
    logged.length = 0;
    settingsFail = true;
    let revision;
    try {
        const first = await post("routing", { roles: { plan: { model: "custom/plan" } } });
        assert.equal(first.res.status, 200);
        revision = first.body.revision;
    } finally {
        settingsFail = false;
    }
    const retry = await post("routing", { roles: { plan: { model: "custom/flash" } }, baseRevision: revision });
    assert.equal(retry.res.status, 200, "a retry against the returned revision is not a 412");
    assert.equal(retry.body.routing.roles.plan.model, "custom/flash");
});

test("POST /reset with a post-persist apply failure still answers 200", async () => {
    logged.length = 0;
    settingsFail = true;
    try {
        const out = await post("reset", {});
        assert.equal(out.res.status, 200);
        assert.equal(out.body.applied, false);
        assert.equal(out.body.revision, await routing.routingRevision());
        assertNoLeak(out.text);
    } finally {
        settingsFail = false;
    }
});

test("POST /undo with a post-persist apply failure still answers 200", async () => {
    // Ensure a backup exists so undo reaches the post-persist step.
    await post("routing", { roles: { plan: { model: "custom/plan" } } });
    await post("routing", { roles: { plan: { model: "custom/flash" } } });
    logged.length = 0;
    settingsFail = true;
    try {
        const out = await post("undo", {});
        assert.equal(out.res.status, 200);
        assert.equal(out.body.applied, false);
        assert.equal(out.body.revision, await routing.routingRevision());
        assertNoLeak(out.text);
    } finally {
        settingsFail = false;
    }
});

test("POST /routers/apply with a post-persist apply failure answers 200 (catalog is pre-persist)", async () => {
    await routing.saveRouter({
        version: 1,
        name: "degrade-lane",
        switching: "manual",
        routes: [{ name: "plan", models: ["custom/plan"] }],
    });
    logged.length = 0;
    settingsFail = true;
    try {
        const out = await post("routers/apply", { name: "degrade-lane" });
        assert.equal(out.res.status, 200);
        assert.equal(out.body.applied, false);
        assert.ok(out.body.warning);
        assert.equal(out.body.revision, await routing.routingRevision());
        assertNoLeak(out.text);
    } finally {
        settingsFail = false;
        await routing.deleteRouter("degrade-lane").catch(() => {});
    }
});

test("a broadcast failure also degrades to 200 and is recorded in diagnostics", async () => {
    logged.length = 0;
    broadcastFail = true;
    try {
        const out = await post("routing", { roles: { plan: { model: "custom/plan" } } });
        assert.equal(out.res.status, 200, "a failed broadcast must not turn a real write into a 500");
        assert.equal(out.body.applied, true, "settings applied fine; only the broadcast degraded");
        assert.ok(out.body.warning, "the broadcast failure carries a warning");
        assert.equal(out.body.warningCode, "broadcastRouting", "a broadcast failure carries its own stable i18n code (#142)");
        assert.equal(out.body.revision, await routing.routingRevision());
        assertNoLeak(out.text);
        const diag = await (await fetch(`${base()}catalog`)).json();
        assert.equal(diag.diagnostics.degraded.at(-1).step, "broadcastRouting");
    } finally {
        broadcastFail = false;
    }
});

test("pre-persist errors keep their exact behavior (412 stale, 400 ClientError)", async () => {
    // Optimistic-concurrency check happens before any write, so it must stay a 412.
    const stale = await post("routing", { roles: { plan: { model: "custom/flash" } }, baseRevision: "deadbeefdeadbeef" });
    assert.equal(stale.res.status, 412);
    assert.equal(stale.body.conflict, true);

    // /undo with no backup throws a ClientError before persisting: unchanged 400.
    await rm(join(artifacts, "routing.json.bak"), { force: true });
    const noUndo = await post("undo", {});
    assert.equal(noUndo.res.status, 400);
    assert.match(noUndo.body.error, /versión anterior/i);
});

test("a degraded response never sets applied:true while the step failed", async () => {
    logged.length = 0;
    settingsFail = true;
    try {
        const out = await post("routing", { roles: { plan: { model: "custom/flash" } } });
        assert.equal(out.res.status, 200);
        assert.notEqual(out.body.applied, true, "a failed apply must not be reported as applied");
        assert.ok(out.body.warning);
    } finally {
        settingsFail = false;
    }
});

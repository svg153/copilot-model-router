// Issue #127 (round-4 scope): every disk write must be atomic AND use a tmp path
// that is unique per in-flight write.
//
// Before the fix, saveRouter / saveRouting / undo* all wrote to a fixed
// `${target}.tmp` (and resetRouting wrote straight to the file, not atomically).
// Two windows saving the same router share that one tmp: the first rename() moves
// it away while the second writeFile/rename is still running, so the second rename
// throws ENOENT and — worse — a half-written tmp can be renamed onto the live file.
// All paths now funnel through one writeAtomic helper with a pid/timestamp/counter
// tmp suffix and a finally cleanup.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const home = await mkdtemp(join(tmpdir(), "model-router-127-atomic-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
const routersDir = join(home, "extensions", "model-router", "routers");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const routing = await import("../routing.mjs");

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

// Windows rejects a concurrent rename onto a locked target with these transient
// errno codes; the integrity guarantee is that the rejection is one of these
// (a retryable lock), never data corruption and never an ENOENT on a shared tmp.
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES", "ENFILE", "EMFILE", "ENOSPC"]);

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    await removeTempDir(home);
});

async function tmpLeftovers(dir) {
    let files = [];
    try {
        files = await readdir(dir);
    } catch {
        return [];
    }
    return files.filter((f) => f.endsWith(".tmp"));
}

function assertTransientOnly(results) {
    for (const r of results.filter((x) => x.status === "rejected")) {
        const code = r.reason?.code ?? "";
        assert.ok(
            TRANSIENT.has(code),
            `expected a transient fs lock failure, got ${code || r.reason?.message}`
        );
    }
}

test("the source uses writeAtomic and no fixed ${target}.tmp path remains", () => {
    const src = readFileSync(join(here, "..", "persistence", "atomic-write.mjs"), "utf8");
    assert.match(src, /async function writeAtomic/, "the unified writeAtomic helper is defined");
    assert.doesNotMatch(src, /`\$\{\s*(?:target|ROUTING_FILE)\s*\}\.tmp`/, "no fixed .tmp path literal");
    assert.doesNotMatch(src, /writeFile\(\s*ROUTING_FILE\b/, "resetRouting no longer writes the live file directly");
});

test("concurrent saveRouter calls never corrupt the file and strand no tmp", async () => {
    const docs = Array.from({ length: 6 }, (_, i) => ({
        version: 1,
        name: "race-router",
        switching: "manual",
        routes: [{ name: `route-${i}`, models: [i % 2 ? "custom/flash" : "custom/plan"] }],
    }));
    const results = await Promise.allSettled(docs.map((doc) => routing.saveRouter(doc)));
    assert.ok(
        results.some((r) => r.status === "fulfilled"),
        "at least one concurrent save persisted (old shared .tmp could fail every rename)"
    );
    assertTransientOnly(results);
    const raw = await readFile(join(routersDir, "race-router.json"), "utf8");
    const parsed = JSON.parse(raw); // throws if a truncated/mixed tmp were renamed onto the live file
    assert.equal(parsed.name, "race-router");
    assert.ok(parsed.routes?.length >= 1, "the persisted router has a complete routes array");
    assert.deepEqual(await tmpLeftovers(routersDir), [], "no stale .tmp files remain");
});

test("concurrent saveRouting calls leave a complete file and no tmp", async () => {
    const patches = Array.from({ length: 6 }, (_, i) => ({
        roles: { plan: { model: i % 2 ? "custom/flash" : "custom/plan" } },
    }));
    const results = await Promise.allSettled(patches.map((p) => routing.saveRouting(p)));
    assert.ok(results.some((r) => r.status === "fulfilled"), "at least one save persisted");
    assertTransientOnly(results);
    const raw = await readFile(join(artifacts, "routing.json"), "utf8");
    assert.doesNotThrow(() => JSON.parse(raw), "routing.json is never left truncated");
    assert.deepEqual(await tmpLeftovers(artifacts), [], "no stale .tmp files remain");
});

test("resetRouting writes atomically (unique tmp + rename, not a direct writeFile)", async () => {
    await routing.saveRouting({ roles: { plan: { model: "custom/flash" } } });
    const out = await routing.resetRouting();
    const raw = await readFile(join(artifacts, "routing.json"), "utf8");
    const onDisk = JSON.parse(raw);
    assert.notEqual(out.roles.plan.model, "custom/flash", "reset moved off the saved override");
    assert.equal(onDisk.roles.plan.model, out.roles.plan.model, "the reset landed on disk complete");
    assert.deepEqual(await tmpLeftovers(artifacts), [], "no stale .tmp files remain after reset");
});

test("concurrent reset + save never strand a stale tmp and keep the file valid", async () => {
    await routing.saveRouting({ roles: { plan: { model: "custom/plan" } } });
    await routing.saveRouting({ roles: { plan: { model: "custom/plan" } } }); // ensure a backup exists
    const results = await Promise.allSettled([
        routing.resetRouting(),
        routing.saveRouting({ roles: { plan: { model: "custom/flash" } } }),
        routing.resetRouting(),
        routing.saveRouting({ roles: { plan: { model: "custom/plan" } } }),
    ]);
    assert.ok(results.some((r) => r.status === "fulfilled"), "at least one write persisted");
    assertTransientOnly(results);
    const raw = await readFile(join(artifacts, "routing.json"), "utf8");
    assert.doesNotThrow(() => JSON.parse(raw), "routing.json valid after a reset/save race");
    assert.deepEqual(await tmpLeftovers(artifacts), [], "no stale .tmp files remain");
});

test("a failed atomic write cleans up its unique tmp instead of stranding ${target}.tmp", async () => {
    // Force rename() to fail by pointing the target at an existing directory. The
    // old fixed-name scheme would leave `broken-router.json.tmp` stranded; the new
    // writeAtomic unlinks its own unique tmp in a finally block.
    await mkdir(routersDir, { recursive: true });
    const blocker = join(routersDir, "broken-router.json");
    await mkdir(blocker, { recursive: true });
    try {
        await assert.rejects(() =>
            routing.saveRouter({
                version: 1,
                name: "broken-router",
                switching: "manual",
                routes: [{ name: "r", models: ["custom/plan"] }],
            })
        );
        assert.deepEqual(await tmpLeftovers(routersDir), [], "the failed write removed its own tmp");
    } finally {
        await rm(blocker, { recursive: true, force: true });
    }
});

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
import { readFileSync, readdirSync } from "node:fs";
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
    const aw = readFileSync(join(here, "..", "persistence", "atomic-write.mjs"), "utf8");
    assert.match(aw, /async function writeAtomic/, "the unified writeAtomic helper is defined");
    assert.doesNotMatch(aw, /`\$\{\s*(?:target|ROUTING_FILE)\s*\}\.tmp`/, "no fixed .tmp path literal");
    // Issue #198 hardening: the fs-failure seam must stay gated behind the explicit env
    // flag, otherwise a direct importer of atomic-write.mjs could arm failures in a real
    // runtime. Pinned here so the split #209 refactor cannot silently drop the gate.
    assert.match(aw, /COPILOT_ROUTER_FS_INJECTION\s*===\s*"1"/, "the fs-injection gate reads the env flag");
    assert.match(
        aw,
        /export function injectFsFailure[\s\S]*?if \(!fsInjectionEnabled\(\)\) return;/,
        "injectFsFailure stays gated behind fsInjectionEnabled"
    );
    assert.match(
        aw,
        /export function clearInjectedFsFailure[\s\S]*?if \(!fsInjectionEnabled\(\)\) return;/,
        "clearInjectedFsFailure stays gated behind fsInjectionEnabled"
    );

    // Issue #210: after split #209 the live routing.json writes (save/reset/undo) moved to
    // the routing-persistence facade, so ROUTING_FILE and resetRouting no longer exist in
    // atomic-write.mjs — the old scan there passed vacuously and the guard was dead. Scan
    // the facade plus every persistence submodule, the files where ROUTING_FILE actually lives.
    const sources = new Map([
        ["routing-persistence.mjs (facade)", readFileSync(join(here, "..", "routing-persistence.mjs"), "utf8")],
    ]);
    const persistenceDir = join(here, "..", "persistence");
    for (const f of readdirSync(persistenceDir)) {
        if (f.endsWith(".mjs")) sources.set(`persistence/${f}`, readFileSync(join(persistenceDir, f), "utf8"));
    }
    // The facade must route the live routing.json write through the atomic seam...
    assert.match(
        sources.get("routing-persistence.mjs (facade)"),
        /writeAtomic\(\s*ROUTING_FILE\b/,
        "the facade writes routing.json via writeAtomic"
    );
    // ...and no persistence source may write the live routing.json directly (bypassing it).
    for (const [name, src] of sources) {
        assert.doesNotMatch(
            src,
            /writeFile\w*\(\s*ROUTING_FILE\b/,
            `${name} must not write the live routing.json directly (bypasses the atomic seam)`
        );
        assert.doesNotMatch(
            src,
            /writeFile\w*\(\s*join\(\s*ARTIFACT_DIR\s*,\s*["']routing\.json["']/,
            `${name} must not hardcode a direct routing.json write path`
        );
    }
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

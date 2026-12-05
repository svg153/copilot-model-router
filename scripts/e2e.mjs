#!/usr/bin/env node
// Issue #128: REAL end-to-end suite for the loopback server + renderer.
//
// Unlike scripts/smoke.mjs (which only runs `node --check`) this boots the
// actual server (startServer from model-router/server.mjs) on an ephemeral
// 127.0.0.1 port, points COPILOT_HOME at a throwaway directory, and drives the
// documented flows over HTTP:
//
//   1. GET /routing and GET /routers reply with Cache-Control: no-store and a revision.
//   2. POST /routers/save with the token -> 200, the router shows up in GET /routers.
//   3. POST /routing (config save) -> 200 with a new revision; POST /routers/apply ->
//      200 and GET /routing reflects the applied router (model pins).
//   4. POST /undo -> restores the previous state.
//   5. POST with a stale revision -> 412 with a ClientError body (never a 500).
//   6. POST without the token -> 403; GET /catalog answers with the catalog + diagnostics.
//      GET /events without the token -> 403 and no SSE slot is used (#197).
//   7. GET / embeds BOOT.routerToken and the eight client-*.mjs modules.
//   8. The pins /routers/apply wrote survive a restart: a second, independent
//      server over the same COPILOT_HOME reads them back from disk, and undo on
//      that rebooted process restores the saved state (issue #264).
//   9. A save sent with the real revision a client was handed, after a second
//      writer advanced the file, is rejected with a 412 conflict (If-Match style
//      precondition) on both /routing and /routers/save; a non-stale save passes.
//   10. GET /catalog is partitioned by provider so the renderer can filter to a
//      single manufacturer: selecting one provider yields exactly its models and
//      never leaks another's (issue #264).
//   11. A per-agent model pin (routing.subagents.agents.<type>.model) saved over
//      HTTP is persisted to disk, handed to the applySubagentSettings hook, and
//      projected onto the SubagentSettings wire shape the SDK consumes (issue #335).
//
// Acceptance: "npm run e2e" prints ok N/N and exits non-zero on failure. No
// secrets are logged: the per-instance token is only ever printed masked. The
// user's real files are never touched: everything runs in a temp dir that is
// removed on exit. Removal and server close are best-effort (issue #143) — a
// Windows EBUSY warns instead of rejecting, so teardown cannot turn a green run
// red nor hide the flow results behind an unhandled rejection.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
// Issue #143: one source for the resilient teardown and the leak regex, shared
// with the unit suites. Loaded before the boot so the failure path can clean up.
const { closeServer, removeTempDir, assertNoPathLeak: assertNoLeakedPaths } = await import(
    pathToFileURL(join(repoRoot, "model-router", "test", "suite-helpers.mjs")).href
);

// ---- 1. Isolated home + stub catalog ---------------------------------------
//
// COPILOT_HOME must be set BEFORE routing.mjs resolves ARTIFACT_DIR.
const home = await mkdtemp(join(tmpdir(), "model-router-e2e-"));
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

const { startServer } = await import(pathToFileURL(join(repoRoot, "model-router", "server.mjs")).href);
const routing = await import(pathToFileURL(join(repoRoot, "model-router", "routing.mjs")).href);

const STUB_CATALOG = {
    providers: [
        {
            id: "custom",
            label: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                { id: "custom/strong", label: "Strong", vendor: "custom", tier: "high" },
            ],
        },
        // Issue #264: a second provider so the catalog can be filtered by it (the
        // renderer's provider filter is what the flow 10 invariant test pins).
        {
            id: "other",
            label: "other",
            name: "other",
            models: [
                { id: "other/big", label: "Big", vendor: "other", tier: "high" },
            ],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

// Router saves/loads validate model ids against the detected catalog, so the
// e2e stub catalog must be visible to routing-core as well (extension.mjs does
// exactly this at boot: setDefaultCatalogLoader(fetchCatalog().providers)).
routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);

const appliedPins = [];
let entry;
const failures = [];

try {
    entry = await startServer({
        fetchCatalog: async () => STUB_CATALOG,
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async (doc) => {
            appliedPins.push(doc);
            return true;
        },
        // Errors that reach the log channel must never be echoed to the client;
        // collected (and asserted empty) so a silent 500 cannot slip through.
        logError: (error) => {
            failures.push(`unexpected server error logged: ${error?.stack ?? error}`);
        },
    });
} catch (error) {
    console.error(`FAIL boot: ${error?.stack ?? error}`);
    await removeTempDir(home);
    process.exit(1);
}

const base = entry.url;
const token = entry.token;

// ---- helpers ---------------------------------------------------------------

async function get(path) {
    const res = await fetch(`${base}${path}`);
    const text = await res.text();
    return { res, text, json: text.startsWith("{") ? JSON.parse(text) : null };
}

async function post(path, body, opts = {}) {
    const headers = { "Content-Type": "application/json" };
    if (!opts.noToken) headers["X-Router-Token"] = token;
    const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    return { res, text, json: text ? JSON.parse(text) : null };
}

function mask(secret) {
    return `${secret.slice(0, 4)}…${secret.slice(-2)}`;
}

// Issue #143: the old guard was assert.doesNotMatch(text, /[A-Za-z]:[\\/]/). That
// shape also matches any "word:" followed by a slash (the "p:/" of "https://", a
// data: URI), so a body leaking nothing could fail it. The shared helper keeps the
// drive letter standalone, and the absolute paths this run owns are checked by
// string identity — the leak that actually matters here, and the only one
// detectable on Linux, where no drive prefix exists.
function assertNoPathLeak(text, label) {
    assertNoLeakedPaths(text, label, [home, repoRoot]);
}

function check(name, fn) {
    return (async () => {
        try {
            await fn();
            return true;
        } catch (error) {
            failures.push(`${name}: ${error?.message ?? error}`);
            console.error(`FAIL ${name}\n${error?.stack ?? error}`);
            return false;
        }
    })();
}

let passed = 0;
function report(name, ok) {
    if (ok) {
        passed += 1;
        console.log(`ok  ${name}`);
    }
    return ok;
}

console.log(`e2e: server on ${base} (token ${mask(token)}), data dir ${relative(process.cwd(), home) || home}`);

// ---- flow 1: GETs are no-store and carry a revision -------------------------
report(
    "1/11 GET /routing + /routers answer no-store with a revision",
    await check("flow 1", async () => {
        for (const path of ["routing", "routers"]) {
            const out = await get(path);
            assert.equal(out.res.status, 200, `GET /${path} status`);
            assert.equal(out.res.headers.get("cache-control"), "no-store", `GET /${path} no-store`);
            assert.equal(typeof out.json.revision, "string", `GET /${path} revision`);
            assert.ok(out.json.revision.length > 0, `GET /${path} revision is not empty`);
        }
    })
);

// ---- flow 2: POST /routers/save with the token ------------------------------
const ROUTER = {
    version: 1,
    name: "e2e-demo",
    switching: "manual",
    routes: [
        // Names are chosen so ROLE_ROUTE_HINTS maps them onto workflow roles
        // during /routers/apply (flow 3): "design..." -> plan, "quick edit" -> execute.
        { name: "deep-design", models: ["custom/plan"], effort: "high" },
        { name: "quick-edit", models: ["custom/flash"] },
    ],
};
report(
    "2/11 POST /routers/save (token) -> 200 and the router lists in GET /routers",
    await check("flow 2", async () => {
        const out = await post("routers/save", ROUTER);
        assert.equal(out.res.status, 200, `save status ${out.res.status}: ${out.text}`);
        assert.equal(out.json.router.name, ROUTER.name);
        assert.ok(out.json.revision, "save returns the new routers revision");

        const list = await get("routers");
        const names = (list.json.routers ?? []).map((r) => r.name);
        assert.ok(names.includes(ROUTER.name), `GET /routers contains ${ROUTER.name}; got ${names.join(", ")}`);

        // Persisted to disk inside the temp home only.
        const onDisk = JSON.parse(await readFile(join(home, "extensions", "model-router", "routers", `${ROUTER.name}.json`), "utf8"));
        assert.equal(onDisk.name, ROUTER.name);

        // The response must not leak the token or any absolute path.
        assert.ok(!out.text.includes(token), "the token never appears in a response body");
        assertNoPathLeak(out.text, "the routers/save 200 body");
    })
);

// ---- flow 3: save config + apply router -> pins land in GET /routing --------
let preApplyRevision;
report(
    "3/11 POST /routing -> new revision; POST /routers/apply -> GET /routing shows the pins",
    await check("flow 3", async () => {
        // A plain config save (model + effort pins) must bump the revision.
        const before = await get("routing");
        preApplyRevision = before.json.revision;
        const saved = await post("routing", { roles: { plan: { model: "custom/strong", effort: "medium" } } });
        assert.equal(saved.res.status, 200, `routing save: ${saved.text}`);
        assert.notEqual(saved.json.revision, preApplyRevision, "saving changes the revision");
        assert.equal(saved.json.applied, true, "the stub apply hook reports the settings landed");
        assert.equal(saved.json.routing.roles.plan.model, "custom/strong");
        assert.equal(saved.json.routing.roles.plan.effort, "medium");
        assert.equal(
            saved.json.revision,
            await routing.routingRevision(),
            "the 200 carries the revision that is on disk"
        );

        // Applying the router turns its routes into role pins and records the
        // router as activeRouter (issues #119/#121).
        const applied = await post("routers/apply", { name: ROUTER.name });
        assert.equal(applied.res.status, 200, `apply: ${applied.text}`);
        assert.ok(Object.keys(applied.json.matched ?? {}).length, "apply matched at least one route");
        assert.deepEqual(applied.json.unresolved ?? [], [], "every route model resolved against the catalog");

        const after = await get("routing");
        assert.equal(after.res.status, 200);
        assert.equal(after.res.headers.get("cache-control"), "no-store");
        assert.equal(after.json.routing.activeRouter?.name, ROUTER.name, "the applied router is active");
        assert.equal(after.json.routing.roles.plan.model, "custom/plan", "plan pinned by deep-design");
        assert.equal(after.json.routing.roles.plan.effort, "high", "effort pin persisted");
        assert.equal(after.json.routing.roles.execute?.model, "custom/flash", "execute pinned by quick-edit");

        // The pushed subagent settings reflect the same pins (server -> hook).
        const lastPush = appliedPins.at(-1);
        assert.equal(lastPush?.roles?.plan?.model, "custom/plan", "subagent-settings push carries the pins");

        // Disk agrees with what GET /routing reports.
        const disk = JSON.parse(await readFile(join(artifacts, "routing.json"), "utf8"));
        assert.equal(disk.roles.plan.model, "custom/plan");
    })
);

// ---- flow 4: undo restores the previous state -------------------------------
report(
    "4/11 POST /undo restores the state from before the apply",
    await check("flow 4", async () => {
        const out = await post("undo", {});
        assert.equal(out.res.status, 200, `undo: ${out.text}`);
        assert.equal(out.json.routing.roles.plan.model, "custom/strong", "the pin from flow 3's save is back");
        assert.notEqual(out.json.routing.activeRouter?.name, ROUTER.name, "undo rewrote the applied-router snapshot");

        const view = await get("routing");
        assert.equal(view.json.routing.roles.plan.model, "custom/strong", "GET /routing reflects the undo");

        // Undo is a swap: doing it again replays the applied state (single step).
        const redo = await post("undo", {});
        assert.equal(redo.res.status, 200, `second undo: ${redo.text}`);
        assert.equal(redo.json.routing.activeRouter?.name, ROUTER.name, "the swap restores the applied router");
        // Park the file back on the saved (pre-apply) state for the next flows.
        await post("undo", {});
    })
);

// ---- flow 5: stale revision -> 412 ClientError, never a 500 -----------------
report(
    "5/11 POST with a stale baseRevision -> 412 conflict (no 500, no internals)",
    await check("flow 5", async () => {
        const stale = await post("routing", { roles: { plan: { model: "custom/flash" } }, baseRevision: "stale00000000000" });
        assert.equal(stale.res.status, 412, `expected 412, got ${stale.res.status}: ${stale.text}`);
        assert.equal(stale.json.conflict, true);
        assert.ok(stale.json.revision, "the conflict answer carries the current revision");
        assert.ok(stale.json.routing, "the conflict answer carries the current routing");
        assert.ok(!stale.text.includes(token), "no token leak in the 412 body");
        assertNoPathLeak(stale.text, "the routing 412 body");

        // The routers directory has the same optimistic-concurrency contract.
        const staleRouters = await post("routers/save", { ...ROUTER, name: "e2e-other", baseRevision: "stale11111111111" });
        assert.equal(staleRouters.res.status, 412, `routers stale: ${staleRouters.text}`);
        assert.equal(staleRouters.json.conflict, true);
        assert.ok(Array.isArray(staleRouters.json.routers), "the routers 412 returns the current list");
        assertNoPathLeak(staleRouters.text, "the routers 412 body");

        // Undo with no backup is a curated ClientError (issue #118), not a 500.
        await removeTempDir(join(artifacts, "routing.json.bak"));
        const noUndo = await post("undo", {});
        assert.equal(noUndo.res.status, 400, `undo without a backup: ${noUndo.text}`);
        assert.match(noUndo.json.error, /versión anterior/i, "curated ClientError message");
        assertNoPathLeak(noUndo.text, "the undo 400 body");
    })
);

// ---- flow 6: unauthenticated POST/SSE -> 403; GET /catalog is sanitized ------
report(
    "6/11 POST y GET /events sin token -> 403 (sin plazas SSE, #197); GET /catalog responde catálogo + diagnósticos",
    await check("flow 6", async () => {
        const unauth = await fetch(`${base}routing`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ roles: {} }),
        });
        assert.equal(unauth.status, 403, `expected 403, got ${unauth.status}`);
        const unauthBody = await unauth.json();
        assert.match(unauthBody.error, /X-Router-Token/, "403 explains the missing token");
        assert.ok(!JSON.stringify(unauthBody).includes(token), "the 403 body never echoes the token");
        assertNoPathLeak(JSON.stringify(unauthBody), "the 403 body");

        const wrong = await fetch(`${base}reset`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": "deadbeefdeadbeef" },
            body: "{}",
        });
        assert.equal(wrong.status, 403, "a wrong token is rejected too");

        // Issue #197: the SSE endpoint is token-gated as well, and an anonymous
        // stream request must never occupy one of the 4 slots.
        const sseNoToken = await fetch(`${base}events`);
        assert.equal(sseNoToken.status, 403, `GET /events without the token: ${sseNoToken.status}`);
        assert.equal(sseNoToken.headers.get("cache-control"), "no-store", "the SSE refusal is no-store");
        const sseBody = await sseNoToken.text();
        assert.ok(!sseBody.includes(token), "the SSE 403 body never echoes the token");

        for (let i = 0; i < 6; i++) {
            const refused = await fetch(`${base}events?token=`);
            assert.equal(refused.status, 403, `anonymous stream attempt ${i + 1} refused`);
            await refused.body?.cancel?.();
        }
        const sseAuth = await fetch(`${base}events?token=${token}`);
        assert.equal(sseAuth.status, 200, "7 anonymous attempts consumed no slots: the real client still opens");
        assert.match(sseAuth.headers.get("content-type") || "", /text\/event-stream/, "authenticated stream opens");
        await sseAuth.body?.cancel?.();

        const out = await get("catalog");
        assert.equal(out.res.status, 200);
        assert.equal(out.res.headers.get("cache-control"), "no-store", "catalog is no-store too");
        assert.equal(out.json.catalog.source, STUB_CATALOG.source);
        assert.ok(Array.isArray(out.json.catalog.providers) && out.json.catalog.providers.length, "providers listed");
        const diag = out.json.diagnostics;
        assert.ok(diag, "diagnostics present");
        assert.equal(typeof diag.modelCount, "number");
        assert.ok(diag.roles, "per-role availability table");
        assert.ok(Array.isArray(diag.degraded), "degraded event list (issue #120)");
        assert.equal(diag.degraded.length, 0, "no degraded steps were recorded during this run");
        assert.ok(!out.text.includes(token), "no token in the catalog payload");
    })
);

// ---- flow 7: canvas HTML embeds BOOT.routerToken + the 8 client modules -----
report(
    "7/11 GET / embeds BOOT.routerToken and the eight client-*.mjs modules",
    await check("flow 7", async () => {
        const out = await fetch(base);
        assert.equal(out.status, 200);
        assert.match(out.headers.get("content-type") ?? "", /text\/html/);
        assert.equal(out.headers.get("cache-control"), "no-store", "the HTML is no-store (issue #107)");
        const html = await out.text();

        // The per-instance token is handed to the page through BOOT.
        assert.match(html, /const BOOT = /, "BOOT bootstrap object present");
        assert.ok(html.includes(`"routerToken":"${token}"`), "BOOT.routerToken carries the live token");

        // Every client-*.mjs on disk must be embedded: its String.raw section
        // starts with a unique first line, which doubles as the marker.
        const dir = join(repoRoot, "model-router", "renderer");
        const { readdirSync } = await import("node:fs");
        const modules = readdirSync(dir).filter((name) => /^client-.+\.mjs$/.test(name)).sort();
        assert.equal(modules.length, 8, `expected the 8 client modules, found ${modules.length}`);
        for (const file of modules) {
            const mod = await import(pathToFileURL(join(dir, file)).href);
            const exported = Object.entries(mod).find(([name]) => name.startsWith("CLIENT_"))?.[1];
            assert.ok(typeof exported === "string" && exported.length, `${file} exports its CLIENT_* string`);
            const marker = exported.split("\n").map((line) => line.trim()).find(Boolean);
            assert.ok(marker, `${file} has a non-empty first line`);
            assert.ok(html.includes(marker), `${file} marker embedded in the HTML: ${marker.slice(0, 60)}`);
        }

        // XSS floor: the renderer never trusts innerHTML with server data.
        assert.ok(!html.includes("innerHTML = BOOT"), "BOOT is not dumped through innerHTML");
    })
);

// ---- flow 8: applied pins survive a server restart (issue #264) -------------
//
// The first seven flows all run against one long-lived process. This flow proves
// that what /routers/apply wrote actually landed on disk: it boots a SECOND,
// independent server over the same throwaway COPILOT_HOME and reads the pins back
// through it — a real reload of the persisted state, not an in-memory read.
let restartEntry;
report(
    "8/11 los pins aplicados sobreviven a un reinicio del servidor (reload desde disco)",
    await check("flow 8", async () => {
        // Park the state on a known save first, then apply the router on top.
        const saved = await post("routing", { roles: { plan: { model: "custom/strong", effort: "low" } } });
        assert.equal(saved.res.status, 200, `pre-restart save: ${saved.text}`);
        const applied = await post("routers/apply", { name: ROUTER.name });
        assert.equal(applied.res.status, 200, `pre-restart apply: ${applied.text}`);
        assert.equal(applied.json.routing.roles.plan.model, "custom/plan", "apply pinned the plan role");

        // A second process sees the same disk: this is the persistence proof.
        restartEntry = await startServer({
            fetchCatalog: async () => STUB_CATALOG,
            fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
            applySubagentSettings: async () => true,
            logError: (error) => {
                failures.push(`unexpected server error logged (restart): ${error?.stack ?? error}`);
            },
        });
        const rebooted = await fetch(`${restartEntry.url}routing`);
        assert.equal(rebooted.status, 200, `GET /routing after restart: ${rebooted.status}`);
        assert.equal(rebooted.headers.get("cache-control"), "no-store", "the rebooted read is no-store");
        const reloaded = await rebooted.json();
        assert.equal(reloaded.routing.roles.plan.model, "custom/plan", "the pin persisted across the restart");
        assert.equal(reloaded.routing.roles.plan.effort, "high", "the effort pin persisted across the restart");
        assert.equal(reloaded.routing.activeRouter?.name, ROUTER.name, "activeRouter persisted across the restart");

        // Undo over the restarted process walks the same on-disk backup, so the
        // restore is a property of the persisted state, not of process memory.
        const undo = await fetch(`${restartEntry.url}undo`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": restartEntry.token },
            body: "{}",
        });
        assert.equal(undo.status, 200, `undo after restart: ${undo.status}`);
        const undone = await undo.json();
        assert.equal(undone.routing.roles.plan.model, "custom/strong", "undo over the rebooted process restored the saved pin");

        // Leave the primary process parked on the saved (pre-apply) state again so
        // the disk agrees with the first server's in-memory view for flow 9.
        await post("undo", {});
    })
);

// ---- flow 9: If-Match style precondition on the save endpoint (issue #264) --
//
// Flow 5 fired the conflict with a made-up revision. This one uses the *real*
// revision a client would have been handed, then advances the file out from under
// it (a second writer), so the stale-revision 412 is proven to be the actual
// optimistic-concurrency guard rather than a string comparison against garbage.
report(
    "9/11 412 precondition sobre /routing y /routers/save con la revisión real obsoleta",
    await check("flow 9", async () => {
        // Capture the live revisions exactly as the canvas would.
        const rBefore = await get("routing");
        const routersBefore = await get("routers");
        const liveRoutingRev = rBefore.json.revision;
        const liveRoutersRev = routersBefore.json.revision;
        assert.ok(liveRoutingRev && liveRoutersRev, "both revisions are present before the conflict");

        // A second writer advances routing.json, invalidating liveRoutingRev.
        const secondWriter = await post("routing", { roles: { plan: { model: "custom/flash", effort: "medium" } } });
        assert.equal(secondWriter.res.status, 200, `second writer save: ${secondWriter.text}`);
        assert.notEqual(secondWriter.json.revision, liveRoutingRev, "the revision advanced after the second write");

        // The original client now retries with its (now stale) revision -> 412.
        const stale = await post("routing", { roles: { plan: { model: "custom/plan" } }, baseRevision: liveRoutingRev });
        assert.equal(stale.res.status, 412, `stale routing save: ${stale.res.status}: ${stale.text}`);
        assert.equal(stale.json.conflict, true, "the 412 is flagged as a conflict");
        assert.equal(stale.json.revision, secondWriter.json.revision, "the conflict echoes the current revision");
        assert.ok(stale.json.routing, "the conflict carries the current routing for the client to rebase");
        assert.equal(stale.res.headers.get("cache-control"), "no-store", "the conflict answer is no-store");
        assert.ok(!stale.text.includes(token), "no token leak in the conflict body");
        assertNoPathLeak(stale.text, "the routing 412 body");

        // The same contract over the routers save endpoint.
        const routersSecond = await post("routers/save", { ...ROUTER, name: "e2e-conflict" });
        assert.equal(routersSecond.res.status, 200, `routers second writer: ${routersSecond.text}`);
        assert.notEqual(routersSecond.json.revision, liveRoutersRev, "the routers revision advanced after the second write");
        const routersStale = await post("routers/save", { ...ROUTER, name: "e2e-conflict-2", baseRevision: liveRoutersRev });
        assert.equal(routersStale.res.status, 412, `stale routers save: ${routersStale.res.status}: ${routersStale.text}`);
        assert.equal(routersStale.json.conflict, true, "the routers 412 is flagged as a conflict");
        assert.ok(Array.isArray(routersStale.json.routers), "the routers conflict returns the current list");
        assertNoPathLeak(routersStale.text, "the routers 412 body");

        // And a save that *does* carry the fresh revision succeeds (the guard is
        // the revision, not the endpoint): proves a non-stale If-Match passes.
        const freshRoutersRev = routersSecond.json.revision;
        const okSave = await post("routers/save", { ...ROUTER, name: "e2e-conflict-2", baseRevision: freshRoutersRev });
        assert.equal(okSave.res.status, 200, `non-stale routers save: ${okSave.res.status}: ${okSave.text}`);
    })
);

// ---- flow 10: catálogo filtrado por proveedor (issue #264) ------------------
//
// The renderer narrows the whole UI to one manufacturer (client-core providerOf +
// activeModels). That filter is a pure function of the served catalog, so the
// e2e-level contract is: GET /catalog must return providers that are cleanly
// partitioned by provider id, so that filtering to one provider yields exactly
// that provider's models and no one else's. This flow pins that partition over
// HTTP against a two-provider stub.
report(
    "10/11 GET /catalog se puede filtrar por proveedor sin fugas entre proveedores",
    await check("flow 10", async () => {
        const out = await get("catalog");
        assert.equal(out.res.status, 200, `GET /catalog: ${out.res.status}`);
        const providers = out.json.catalog.providers;
        assert.ok(Array.isArray(providers) && providers.length >= 2, `expected 2+ providers to filter, got ${providers?.length}`);

        // The provider filter the renderer applies: a BYOK model belongs to the
        // provider equal to the "<provider>/" prefix of its id (client-core).
        const providerOf = (model) => {
            const slash = String(model.id).indexOf("/");
            return slash > 0 ? model.id.slice(0, slash) : "copilot";
        };
        for (const provider of providers) {
            const forProvider = providers
                .flatMap((p) => p.models)
                .filter((model) => providerOf(model) === provider.id);
            assert.equal(forProvider.length, provider.models.length, `filtering to «${provider.id}» returned the exact partition`);
            assert.ok(forProvider.every((m) => providerOf(m) === provider.id), "no model leaked from another provider");
        }

        // Concretely: selecting the custom provider must exclude the other's model.
        const customOnly = providers.flatMap((p) => p.models).filter((m) => providerOf(m) === "custom");
        assert.ok(customOnly.some((m) => m.id === "custom/plan"), "custom models survive the filter");
        assert.ok(!customOnly.some((m) => m.id === "other/big"), "the other provider's model is filtered out");
        assert.ok(!out.text.includes(token), "no token in the catalog payload");
    })
);

// ---- flow 11: per-agent model pin persisted + honored (issue #335) ----------
//
// Role pins are exercised end-to-end by flows 3/8, and the 412 conflict path by
// flows 5/9, but nothing here drives a *per-subagent* pin (routing.subagents
// .agents.<type>.model) over the real HTTP server. That is the flow the user
// cares about ("pins") yet it was only unit-tested. This flow proves it end to
// end: a pin saved over POST /routing is (a) echoed in the 200 body, (b) readable
// via GET /routing, (c) on disk in routing.json, (d) handed to the
// applySubagentSettings hook, (e) projected onto the SubagentSettings wire shape
// the SDK consumes, and (f) reverted by a single POST /undo.
//
// A unique non-builtin type ("e2e-pinned-agent") is used so the before/after
// state is deterministic: no other flow and none of the first-run defaults ever
// add it, so undo must remove it. custom/strong exists in STUB_CATALOG, so the
// pin resolves exactly with no model-healing.
report(
    "11/11 un pin por subagente se persiste, llega al hook, se proyecta al cable y undo lo revierte",
    await check("flow 11", async () => {
        const PIN_TYPE = "e2e-pinned-agent";
        const PIN_MODEL = "custom/strong";

        // Precondition: nothing before this flow pins our unique agent type.
        const before = await get("routing");
        assert.equal(before.res.status, 200, `GET /routing before pin: ${before.res.status}`);
        assert.equal(before.json.routing.subagents?.agents?.[PIN_TYPE], undefined, "unique agent absent before the save");

        // (a) Save the pin; the 200 must carry it and report the apply hook ran.
        const saved = await post("routing", {
            subagents: { agents: { [PIN_TYPE]: { model: PIN_MODEL, effortLevel: "high", modelPolicy: "required" } } },
        });
        assert.equal(saved.res.status, 200, `routing save (subagent pin): ${saved.text}`);
        assert.equal(saved.json.applied, true, "the stub apply hook reports the settings landed");
        const savedPin = saved.json.routing.subagents?.agents?.[PIN_TYPE];
        assert.equal(savedPin?.model, PIN_MODEL, "the 200 body carries the model pin");
        assert.equal(savedPin?.effortLevel, "high", "effortLevel pin persisted");
        assert.equal(savedPin?.modelPolicy, "required", "modelPolicy pin persisted");
        assert.ok(!saved.text.includes(token), "no token in the subagent-pin save body");
        assertNoPathLeak(saved.text, "the subagent-pin save body");

        // (b) A fresh GET shows the same pin.
        const view = await get("routing");
        assert.equal(view.json.routing.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "GET /routing reflects the subagent pin");
        assert.equal(view.json.revision, saved.json.revision, "GET returns the revision the save produced");

        // (c) The pin is on disk (so it survives a server restart that reloads it).
        const disk = JSON.parse(await readFile(join(artifacts, "routing.json"), "utf8"));
        assert.equal(disk.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "the pin is written to routing.json");

        // (d) loadRouting() reads that disk state fresh — the reload path a restart
        //     takes — and still honors the pin.
        const reloaded = await routing.loadRouting();
        assert.equal(reloaded.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "reload from disk keeps the pin");

        // (e) The apply hook received the full doc carrying the pin (server ->
        //     persistence.mjs notifyAfterPersist -> applySubagentSettings), and the
        //     wire projection the SDK consumes exposes it.
        const lastPush = appliedPins.at(-1);
        assert.equal(lastPush?.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "applySubagentSettings hook carries the pin");
        const wire = routing.toSubagentSettings(lastPush ?? reloaded);
        assert.equal(wire.agents[PIN_TYPE]?.model, PIN_MODEL, "SubagentSettings wire carries the pin");
        assert.equal(wire.agents[PIN_TYPE]?.modelPolicy, "required", "wire carries modelPolicy");

        // (f) Undo swaps back to the state captured before this save (our unique
        //     agent absent); the hook is fired again with the reverted doc.
        const undo = await post("undo", {});
        assert.equal(undo.res.status, 200, `undo subagent pin: ${undo.text}`);
        assert.equal(undo.json.routing.subagents?.agents?.[PIN_TYPE], undefined, "undo removed the subagent pin");
        const afterUndo = await get("routing");
        assert.equal(afterUndo.json.routing.subagents?.agents?.[PIN_TYPE], undefined, "GET /routing agrees the pin is gone");
        assert.equal(appliedPins.at(-1)?.subagents?.agents?.[PIN_TYPE], undefined, "undo re-fires the hook with the reverted doc");
    })
);

// ---- teardown ---------------------------------------------------------------
// Best-effort (issue #143): a Windows EBUSY on the temp home used to reject here
// and mask the flow results. Close first, then remove, then report.
if (restartEntry) await closeServer(restartEntry);
await closeServer(entry);
const cleanedUp = await removeTempDir(home);

// A logged internal error means some handler threw and the client got a
// sanitized 500 — a real failure even if the status assertions happened to pass.
// Leftover temp directories, by contrast, are an environment nuisance: warned,
// never a failure, so cleanup can no longer turn a green run red.
if (!cleanedUp && existsSync(home)) console.warn(`e2e: warning: temp home still present after cleanup: ${home}`);

const total = 11;
if (failures.length) {
    console.error(`e2e: ${passed}/${total} flows pass; ${failures.length} problem(s):`);
    for (const failure of failures) console.error(` - ${failure}`);
    process.exit(1);
}
console.log(`e2e: ok ${passed}/${total}`);

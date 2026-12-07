// Issue #524: hybrid goldens — the structural (non-cosmetic) companion to the
// byte-exact goldens of renderer-golden.test.mjs.
//
// The byte goldens pin exact renderer output, so any renderer tweak — even a
// deliberate cosmetic one — requires the guarded regeneration ritual
// (docs/golden-files.md, `npm run goldens:update -- --yes`). This file checks
// invariants that must hold regardless of cosmetic edits, so a controlled
// cosmetic change never forces a regen here:
//
//   1. The rendered canvas keeps the structural anchors the client modules
//      and the docs rely on: the ids of the key sections and the tab/panel
//      names wired through data-tab / data-panel.
//   2. The Content-Security-Policy header served by GET / (routes.mjs, issues
//      #464/#484) never falls back to 'unsafe-inline' and pins every inline
//      <script>/<style> block of the SERVED document with a sha256 hash that
//      is recomputed here from the served bytes — proving the hashes in the
//      header are the real ones, not empty or stale fragments.
//
// These values are stable across runs and deliberately NOT byte-exact.
// A failure here means a structural regression (a section id disappeared, a
// CSP hash stopped matching the served HTML): fix the code — there is nothing
// to "regenerate". Only the byte goldens have a regen ritual.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "./suite-helpers.mjs";

const { renderHtml } = await import("../renderer/index.mjs");
const { FIXTURE } = await import("./fixtures/renderer-state.mjs");

// ── 1. Structural anchors of the rendered document ─────────────────────────

// Ids of the key sections: the workflow-role/subagent editors, the routers
// list, the catalog and benchmark tables, the 3D scene and the guide. The
// client-*.mjs modules query these ids at runtime; losing one silently
// empties a whole tab.
const REQUIRED_SECTION_IDS = [
    "tabs",
    "filterBanner",
    "roles",
    "subagents",
    "routingDefs",
    "routersBanner",
    "routersList",
    "routersUndo",
    "catalogSearch",
    "catalogTable",
    "benchTable",
    "scatter",
    "scene3d",
    "guideDefs",
    "apply",
    "reset",
    "refresh",
    "status",
];

// The six canvas tabs: each nav button (data-tab) must have its matching
// panel section (data-panel), or the tab renders an empty page.
const REQUIRED_TABS = ["routing", "routers", "catalog", "bench", "scene", "guide"];

test("rendered canvas keeps the structural section ids (issue #524)", () => {
    const html = renderHtml(FIXTURE);
    for (const id of REQUIRED_SECTION_IDS) {
        assert.ok(
            html.includes(`id="${id}"`),
            `rendered html lost the section id "${id}" — a tab or editor would break silently`,
        );
    }
});

test("every canvas tab has its matching panel section (issue #524)", () => {
    const html = renderHtml(FIXTURE);
    const tabs = new Set([...html.matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]));
    const panels = new Set([...html.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]));
    for (const tab of REQUIRED_TABS) {
        assert.ok(tabs.has(tab), `nav button data-tab="${tab}" is missing`);
        assert.ok(panels.has(tab), `section data-panel="${tab}" is missing`);
    }
    assert.deepEqual(
        [...tabs].sort(),
        [...panels].sort(),
        "data-tab buttons and data-panel sections diverged",
    );
});

// ── 2. CSP sha256 hashes served by GET / (routes.mjs, issues #464/#484) ────

// Isolation before importing routes.mjs: routing.mjs resolves ARTIFACT_DIR to
// COPILOT_HOME, so the handler reads a throwaway routing.json (same pattern as
// server-routes.test.mjs). The live-session dependencies stay injected stubs.
const home = await mkdtemp(join(tmpdir(), "model-router-524-structural-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({ version: 1, roles: { plan: { model: "custom/plan", effort: "high" } }, subagents: { agents: {} } }),
);

const { createRequestHandler } = await import("../server/routes.mjs");

const stubCatalog = { providers: [{ id: "custom", models: [{ id: "custom/plan" }] }] };
const stubBenchmarks = { rows: [], meta: {}, source: "none" };

/** Minimal fake http.ServerResponse capturing status/headers/body. */
class MockRes extends EventEmitter {
    constructor() {
        super();
        this.statusCode = 0;
        this.headers = {};
        this.chunks = [];
        this.headersSent = false;
        this.writableEnded = false;
    }
    writeHead(status, headers = {}) {
        this.statusCode = status;
        Object.assign(this.headers, headers);
        this.headersSent = true;
        return this;
    }
    write(chunk) { this.chunks.push(String(chunk)); return true; }
    end(chunk) { if (chunk != null) this.chunks.push(chunk.toString("utf8")); this.writableEnded = true; this.emit("finish"); return this; }
    get body() { return this.chunks.join(""); }
}

/** Minimal fake IncomingMessage for a token-less GET. */
class MockReq extends EventEmitter {
    constructor() {
        super();
        this.method = "GET";
        this.url = "/";
        this.headers = {};
        this.destroyed = false;
    }
    setTimeout() { return this; }
    destroy() { this.destroyed = true; }
}

after(async () => { await removeTempDir(home); });

/** sha256 CSP fragments ('sha256-…' values) of every bare inline block. */
function inlineHashFragments(html, tag) {
    const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
    const out = [];
    let m;
    while ((m = re.exec(html)) !== null) {
        out.push(`'sha256-${createHash("sha256").update(m[1], "utf8").digest("base64")}'`);
    }
    return out;
}

function cspDirective(header, name) {
    const directive = header.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `));
    assert.ok(directive, `Content-Security-Policy has no "${name}" directive`);
    return directive;
}

test("GET / serves a CSP that pins the served inline blocks by sha256 (issue #524)", async () => {
    const entry = { clients: new Set(), heartbeats: new Map(), token: "testtoken", boundPort: 0 };
    const ctx = {
        entry,
        fetchCatalog: async () => stubCatalog,
        fetchBenchmarks: async () => stubBenchmarks,
        reportUnexpected: () => {},
        notifyAfterPersist: async () => ({ applied: true, warning: "", warningCode: "" }),
        withDegraded: (diag) => ({ ...(diag ?? {}), degraded: [] }),
        broadcastRoutersDepth: async () => {},
        requestTimeoutMs: 0,
        sseMaxConnections: 4,
        sseHeartbeatMs: 20_000,
        sseRetryMs: 3_000,
        vendorDir: artifacts,
    };
    const res = new MockRes();
    await createRequestHandler(ctx)(new MockReq(), res);

    assert.equal(res.statusCode, 200, "GET / must serve the canvas");
    const csp = res.headers["Content-Security-Policy"];
    assert.ok(csp, "GET / must set a Content-Security-Policy header");
    // Issue #484 fail-closed: 'unsafe-inline' must never come back.
    assert.ok(!csp.includes("unsafe-inline"), "CSP fell back to 'unsafe-inline' (issue #484 forbids it)");

    // The header hashes must be the sha256 of the inline blocks of the SERVED
    // document — recomputed here from the response bytes, independently of
    // how routes.mjs built them.
    const body = res.body;
    const expectedScripts = inlineHashFragments(body, "script");
    const expectedStyles = inlineHashFragments(body, "style");
    assert.ok(expectedScripts.length > 0, "served document has no inline <script> to hash");
    assert.ok(expectedStyles.length > 0, "served document has no inline <style> to hash");

    const scriptFragments = cspDirective(csp, "script-src").split(/\s+/).filter((token) => token.startsWith("'sha256-"));
    const styleFragments = cspDirective(csp, "style-src").split(/\s+/).filter((token) => token.startsWith("'sha256-"));
    assert.deepEqual(scriptFragments, expectedScripts, "script-src hashes do not match the served inline <script> blocks");
    assert.deepEqual(styleFragments, expectedStyles, "style-src hashes do not match the served inline <style> blocks");
    // Both directives keep 'self' for the bundled assets.
    assert.ok(cspDirective(csp, "script-src").includes("'self'"));
    assert.ok(cspDirective(csp, "style-src").includes("'self'"));
});

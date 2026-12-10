// Per-module renderer tests (issue #35): the golden test pins the whole HTML
// document, these tests localize a regression to the module that broke —
// each client section must be embedded, in order, and the inline-script
// JSON escaping must never let a payload close the <script> block.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const { renderHtml, escapeJsonForScript } = await import("../renderer/index.mjs");
const { STYLES } = await import("../renderer/styles.mjs");
const { BODY } = await import("../renderer/body.mjs");
const { CLIENT_CORE } = await import("../renderer/client-core.mjs");
const { CLIENT_ROUTING } = await import("../renderer/client-routing.mjs");
const { CLIENT_ROUTERS } = await import("../renderer/client-routers.mjs");
const { CLIENT_ROUTERS_CORE } = await import("../renderer/client-routers-core.mjs");
const { CLIENT_CATALOG } = await import("../renderer/client-catalog.mjs");
const { CLIENT_BENCH } = await import("../renderer/client-bench.mjs");
const { CLIENT_SCENE } = await import("../renderer/client-scene.mjs");
const { CLIENT_SCENE_RENDER } = await import("../renderer/client-scene-render.mjs");
const { CLIENT_ACTIONS } = await import("../renderer/client-actions.mjs");
const { CLIENT_MODAL } = await import("../renderer/client-modal.mjs");
const { CLIENT_SSE } = await import("../renderer/client-sse.mjs");
const { FIXTURE } = await import("./fixtures/renderer-state.mjs");

// Same order as the CLIENT join inside renderer/index.mjs. Issue #336: the
// modal and SSE units were extracted out of client-actions.mjs but are still
// embedded through it, so they are listed after it (their first lines appear
// inside the actions section of the rendered document). Issue #466 follows the
// same rule for client-scene-render.mjs, extracted out of client-scene.mjs.
const CLIENT_MODULES = {
    "client-core": CLIENT_CORE,
    "client-routing": CLIENT_ROUTING,
    "client-routers": CLIENT_ROUTERS,
    // Issue #470: the routing core is a separate module but is still embedded
    // through CLIENT_ROUTERS (client-routers.mjs re-joins the fragments), so
    // its first lines appear right after the routers section header.
    "client-routers-core": CLIENT_ROUTERS_CORE,
    "client-catalog": CLIENT_CATALOG,
    "client-bench": CLIENT_BENCH,
    "client-scene": CLIENT_SCENE,
    "client-scene-render": CLIENT_SCENE_RENDER,
    "client-actions": CLIENT_ACTIONS,
    "client-modal": CLIENT_MODAL,
    "client-sse": CLIENT_SSE,
};

function firstLine(src) {
    return src.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

// Issue #122: the golden guard pins every client-*.mjs on disk, but a module
// could be pinned and still never embedded (missing from the CLIENT join in
// renderer/index.mjs) and a hand-maintained list could drift. These guards
// derive the client module set from the filesystem so that adding a
// client-*.mjs without embedding it (or without listing it here) fails loudly.
const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER_DIR = join(HERE, "..", "renderer");

// Issue #920: client-health.mjs and client-history.mjs are on-demand panel
// chunks served at /panels/<name>.js when the Routers tab activates; issue
// #942 adds client-guide.mjs at /panels/guide.js for the Guide tab and issue
// #943 adds client-compare.mjs at /panels/compare.js for the Bench tab. They
// are deliberately NOT embedded in the inline entry, so the disk-coverage
// guard below must not expect them here.
const LAZY_CHUNK_MODULES = new Set(["client-health", "client-history", "client-guide", "client-compare"]);

function diskClientModules() {
    return readdirSync(RENDERER_DIR)
        .filter((name) => /^client-.+\.mjs$/.test(name) && !LAZY_CHUNK_MODULES.has(name.replace(/\.mjs$/, "")))
        .sort();
}

test("escapeJsonForScript escapes angle brackets so a value cannot close the inline script", () => {
    assert.equal(
        escapeJsonForScript({ payload: "</script><img src=x onerror=alert(1)>" }),
        '{"payload":"\\u003c/script\\u003e\\u003cimg src=x onerror=alert(1)\\u003e"}'
    );
});

test("escapeJsonForScript escapes the U+2028/U+2029 line separators", () => {
    assert.equal(escapeJsonForScript("a\u2028b\u2029c"), '"a\\u2028b\\u2029c"');
});

test("escapeJsonForScript maps null and undefined to null", () => {
    assert.equal(escapeJsonForScript(null), "null");
    assert.equal(escapeJsonForScript(undefined), "null");
});

test("renderHtml embeds every client module section", () => {
    const html = renderHtml(FIXTURE);
    for (const [name, src] of Object.entries(CLIENT_MODULES)) {
        const marker = firstLine(src);
        assert.ok(marker.length > 0, `${name} exports no content`);
        assert.ok(html.includes(marker), `renderHtml is missing the ${name} section`);
    }
});

test("renderHtml composes the client modules in declared order", () => {
    const html = renderHtml(FIXTURE);
    let previous = -1;
    for (const [name, src] of Object.entries(CLIENT_MODULES)) {
        const at = html.indexOf(firstLine(src));
        assert.ok(at > previous, `${name} section is out of order`);
        previous = at;
    }
});

test("renderHtml embeds the style and body sections", () => {
    const html = renderHtml(FIXTURE);
    assert.ok(html.includes(firstLine(STYLES)), "renderHtml is missing the styles section");
    assert.ok(html.includes(firstLine(BODY)), "renderHtml is missing the body section");
});

test("renderHtml BOOT payload cannot break out of the inline script", () => {
    const html = renderHtml({
        ...FIXTURE,
        routing: { ...FIXTURE.routing, note: "</script><img src=x onerror=alert(1)>" },
    });
    assert.ok(!html.includes("</script><img"), "raw script-close payload leaked into the html");
    assert.ok(html.includes("\\u003c/script"), "escaped payload missing from the BOOT json");
});

// Issue #122 — CLIENT_MODULES is listed by hand; without this it could silently
// drop or gain an entry relative to what actually lives in renderer/. Fails if a
// client-*.mjs is added to disk but not listed here, or vice versa.
test("CLIENT_MODULES covers exactly the client-*.mjs files on disk", () => {
    const onDisk = diskClientModules().map((file) => file.replace(/\.mjs$/, ""));
    const listed = Object.keys(CLIENT_MODULES);
    const missing = onDisk.filter((name) => !listed.includes(name));
    const extra = listed.filter((name) => !onDisk.includes(name));
    assert.deepEqual(
        listed.slice().sort(),
        onDisk.slice().sort(),
        `CLIENT_MODULES is out of sync with renderer/ (missing=${missing.join(",") || "-"} extra=${extra.join(",") || "-"})`
    );
});

// Issue #122 — a pinned module could be absent from the index.mjs CLIENT join,
// so it would never reach the browser. Derive the set from disk and assert the
// rendered document actually embeds each one, closing the composition gap.
test("renderHtml embeds every client module present on disk", async () => {
    const html = renderHtml(FIXTURE);
    const modules = diskClientModules();
    assert.ok(modules.length > 0, "no renderer client modules found on disk");
    for (const file of modules) {
        const name = file.replace(/\.mjs$/, "");
        const exportName = name.replace(/-/g, "_").toUpperCase();
        const mod = await import(pathToFileURL(join(RENDERER_DIR, file)).href);
        const src = mod[exportName];
        assert.equal(typeof src, "string", `${name} must export a ${exportName} string`);
        const marker = firstLine(src);
        assert.ok(marker.length > 0, `${name} exports empty content`);
        assert.ok(html.includes(marker), `renderHtml is missing the ${name} section (not embedded in the CLIENT join)`);
    }
});

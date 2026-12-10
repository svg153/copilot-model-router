// Golden tests (issue #86): one whole-document golden plus one golden per
// renderer module, so a regression localizes to the module that broke instead
// of only failing "the whole html changed". Regenerate the golden files only
// together with an intentional, reviewed renderer change, via the guarded
// script of issue #261 (it refuses to write without an explicit confirmation):
//   npm run goldens:update -- --yes
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { renderHtml } = await import("../renderer/index.mjs");
const { FIXTURE } = await import("./fixtures/renderer-state.mjs");

test("renderer output is byte-identical to the committed golden html", () => {
    const golden = readFileSync(join(HERE, "__golden__", "renderer.html"), "utf8");
    const rendered = renderHtml(FIXTURE);
    assert.equal(rendered.length, golden.length);
    assert.ok(rendered === golden, "rendered html differs from golden");
});

// The main renderer modules, each pinned against its own golden file. The four
// tab modules named by issue #86 (catalog, bench/comparativas, routing, guide)
// are included, plus styles, body and the remaining client modules so every
// section of the document has an independent byte-level pin.
const RENDERER_MODULE_GOLDENS = [
    { spec: "../renderer/styles.mjs", export: "STYLES", golden: "styles.css" },
    { spec: "../renderer/body.mjs", export: "BODY", golden: "body.html" },
    { spec: "../renderer/client-core.mjs", export: "CLIENT_CORE", golden: "client-core.js" },
    { spec: "../renderer/client-routing.mjs", export: "CLIENT_ROUTING", golden: "client-routing.js" },
    { spec: "../renderer/client-routers.mjs", export: "CLIENT_ROUTERS", golden: "client-routers.js" },
    { spec: "../renderer/client-routers-core.mjs", export: "CLIENT_ROUTERS_CORE", golden: "client-routers-core.js" },
    { spec: "../renderer/client-catalog.mjs", export: "CLIENT_CATALOG", golden: "client-catalog.js" },
    { spec: "../renderer/client-bench.mjs", export: "CLIENT_BENCH", golden: "client-bench.js" },
    { spec: "../renderer/client-scene.mjs", export: "CLIENT_SCENE", golden: "client-scene.js" },
    { spec: "../renderer/client-scene-render.mjs", export: "CLIENT_SCENE_RENDER", golden: "client-scene-render.js" },
    { spec: "../renderer/client-guide.mjs", export: "CLIENT_GUIDE", golden: "client-guide.js" },
    { spec: "../renderer/client-actions.mjs", export: "CLIENT_ACTIONS", golden: "client-actions.js" },
    { spec: "../renderer/client-modal.mjs", export: "CLIENT_MODAL", golden: "client-modal.js" },
    { spec: "../renderer/client-sse.mjs", export: "CLIENT_SSE", golden: "client-sse.js" },
    // Issue #920: on-demand panel chunks (served at /panels/health.js and
    // /panels/history.js), byte-pinned like the eager modules.
    { spec: "../renderer/client-health.mjs", export: "CLIENT_HEALTH", golden: "client-health.js" },
    { spec: "../renderer/client-history.mjs", export: "CLIENT_HISTORY", golden: "client-history.js" },
    // Issue #943: the «Comparar modelos» chunk (/panels/compare.js), pinned too.
    { spec: "../renderer/client-compare.mjs", export: "CLIENT_COMPARE", golden: "client-compare.js" },
    // Issue #963 (round 2): the Bench panel renderers chunk (/panels/bench-panel.js).
    { spec: "../renderer/client-bench-panel.mjs", export: "CLIENT_BENCH_PANEL", golden: "client-bench-panel.js" },
];

for (const { spec, export: exportName, golden: goldenName } of RENDERER_MODULE_GOLDENS) {
    test(`renderer module ${exportName} is byte-identical to golden ${goldenName}`, async () => {
        const mod = await import(spec);
        const actual = mod[exportName];
        assert.equal(typeof actual, "string", `${exportName} must export a string`);
        assert.ok(actual.length > 0, `${exportName} must not be empty`);
        const expected = readFileSync(join(HERE, "__golden__", goldenName), "utf8");
        assert.equal(actual.length, expected.length, `${exportName} length differs from golden ${goldenName}`);
        assert.ok(actual === expected, `${exportName} differs from golden ${goldenName}`);
    });
}

// Issue #103: guard the pin set itself, not just the bytes it currently pins.
// A new renderer/client-*.mjs added without a RENDERER_MODULE_GOLDENS entry
// silently escapes the byte-level pin — exactly how client-routers.mjs went
// unpinned until issue #113. Naming is derived from the module file, so adding
// a client module forces its own golden pin.
const RENDERER_DIR = join(HERE, "..", "renderer");
const UPDATE_SCRIPT = join(HERE, "..", "..", "scripts", "update-goldens.mjs");
const LEGACY_ALIAS = join(HERE, "..", "..", "scripts", "regen-golden.mjs");

test("every renderer client module has its own byte-level golden pin", () => {
    const clientModules = readdirSync(RENDERER_DIR)
        .filter((name) => /^client-.+\.mjs$/.test(name))
        .sort();
    assert.ok(clientModules.length > 0, "no renderer client modules found");

    const pinnedByGolden = new Map(RENDERER_MODULE_GOLDENS.map((entry) => [entry.golden, entry]));
    for (const file of clientModules) {
        const stem = file.replace(/\.mjs$/, "");
        const golden = `${stem}.js`;
        const exportName = stem.replace(/-/g, "_").toUpperCase();

        const entry = pinnedByGolden.get(golden);
        assert.ok(entry, `${file} has no golden pin in RENDERER_MODULE_GOLDENS`);
        assert.equal(entry.spec, `../renderer/${file}`, `${golden} pins the wrong module`);
        assert.equal(entry.export, exportName, `${golden} pins the wrong export`);

        const expected = readFileSync(join(HERE, "__golden__", golden), "utf8");
        assert.ok(expected.length > 0, `golden ${golden} is empty`);
    }
});

test("update-goldens.mjs regenerates every golden pinned by RENDERER_MODULE_GOLDENS", () => {
    const script = readFileSync(UPDATE_SCRIPT, "utf8");
    for (const { spec, export: exportName, golden } of RENDERER_MODULE_GOLDENS) {
        const modulePath = spec.replace(/^\.\.\//, "");
        assert.ok(script.includes(modulePath), `update-goldens.mjs never loads ${modulePath}`);
        assert.ok(script.includes(exportName), `update-goldens.mjs never reads ${exportName}`);
        assert.ok(script.includes(`"${golden}"`), `update-goldens.mjs never writes ${golden}`);
    }
});

test("legacy regen-golden.mjs delegates to the guarded update-goldens.mjs (issue #261)", () => {
    const alias = readFileSync(LEGACY_ALIAS, "utf8");
    // The old command must not keep its own write path; it forwards to the
    // script that requires an explicit --yes / UPDATE_GOLDENS=1 confirmation.
    assert.ok(alias.includes("./update-goldens.mjs"), "regen-golden.mjs no longer delegates to update-goldens.mjs");
    assert.ok(!alias.includes("writeFileSync"), "regen-golden.mjs still writes goldens itself");
});

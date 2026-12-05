// Golden tests (issue #86): one whole-document golden plus one golden per
// renderer module, so a regression localizes to the module that broke instead
// of only failing "the whole html changed". Regenerate the golden files only
// together with an intentional, reviewed renderer change, via:
//   npm run regen-golden
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    { spec: "../renderer/client-catalog.mjs", export: "CLIENT_CATALOG", golden: "client-catalog.js" },
    { spec: "../renderer/client-bench.mjs", export: "CLIENT_BENCH", golden: "client-bench.js" },
    { spec: "../renderer/client-scene.mjs", export: "CLIENT_SCENE", golden: "client-scene.js" },
    { spec: "../renderer/client-guide.mjs", export: "CLIENT_GUIDE", golden: "client-guide.js" },
    { spec: "../renderer/client-actions.mjs", export: "CLIENT_ACTIONS", golden: "client-actions.js" },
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

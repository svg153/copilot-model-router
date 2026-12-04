// Regenerates every golden under test/__golden__ from the current renderer
// modules: the whole-document html plus one fragment per module (issue #86).
// Run from the model-router directory: node scripts/regen-golden.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { renderHtml } = await import("../renderer/index.mjs");
const { FIXTURE } = await import("../test/fixtures/renderer-state.mjs");
const { STYLES } = await import("../renderer/styles.mjs");
const { BODY } = await import("../renderer/body.mjs");
const { CLIENT_CORE } = await import("../renderer/client-core.mjs");
const { CLIENT_ROUTING } = await import("../renderer/client-routing.mjs");
const { CLIENT_CATALOG } = await import("../renderer/client-catalog.mjs");
const { CLIENT_BENCH } = await import("../renderer/client-bench.mjs");
const { CLIENT_SCENE } = await import("../renderer/client-scene.mjs");
const { CLIENT_GUIDE } = await import("../renderer/client-guide.mjs");
const { CLIENT_ACTIONS } = await import("../renderer/client-actions.mjs");

// Must stay in sync with RENDERER_MODULE_GOLDENS in test/renderer-golden.test.mjs.
const MODULE_GOLDENS = [
    ["styles.css", STYLES],
    ["body.html", BODY],
    ["client-core.js", CLIENT_CORE],
    ["client-routing.js", CLIENT_ROUTING],
    ["client-catalog.js", CLIENT_CATALOG],
    ["client-bench.js", CLIENT_BENCH],
    ["client-scene.js", CLIENT_SCENE],
    ["client-guide.js", CLIENT_GUIDE],
    ["client-actions.js", CLIENT_ACTIONS],
];

const goldenDir = join(HERE, "..", "test", "__golden__");
const html = renderHtml(FIXTURE);
writeFileSync(join(goldenDir, "renderer.html"), html, "utf8");
console.log("golden regenerated: renderer.html", Buffer.byteLength(html, "utf8"), "bytes");

for (const [name, content] of MODULE_GOLDENS) {
    writeFileSync(join(goldenDir, name), content, "utf8");
    console.log("golden regenerated:", name, Buffer.byteLength(content, "utf8"), "bytes");
}

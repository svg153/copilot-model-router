// Regenerate every golden under model-router/test/__golden__ from the shared
// renderer fixture: the whole-document html plus one fragment per renderer
// module (issue #86), so refreshing the goldens is one reviewed command
// instead of a hand-rolled one-liner.
//
// Usage (from anywhere): node scripts/regen-golden.mjs
// Commit the regenerated goldens only together with an intentional, reviewed
// renderer change; the golden tests then pin them byte-for-byte.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const GOLDEN_DIR = join(ROOT, "model-router", "test", "__golden__");

async function load(relative) {
    return import(pathToFileURL(join(ROOT, relative)).href);
}

const { renderHtml } = await load("model-router/renderer/index.mjs");
const { FIXTURE } = await load("model-router/test/fixtures/renderer-state.mjs");
const { STYLES } = await load("model-router/renderer/styles.mjs");
const { BODY } = await load("model-router/renderer/body.mjs");
const { CLIENT_CORE } = await load("model-router/renderer/client-core.mjs");
const { CLIENT_ROUTING } = await load("model-router/renderer/client-routing.mjs");
const { CLIENT_ROUTERS } = await load("model-router/renderer/client-routers.mjs");
const { CLIENT_CATALOG } = await load("model-router/renderer/client-catalog.mjs");
const { CLIENT_BENCH } = await load("model-router/renderer/client-bench.mjs");
const { CLIENT_SCENE } = await load("model-router/renderer/client-scene.mjs");
const { CLIENT_GUIDE } = await load("model-router/renderer/client-guide.mjs");
const { CLIENT_ACTIONS } = await load("model-router/renderer/client-actions.mjs");

// Must stay in sync with RENDERER_MODULE_GOLDENS in
// model-router/test/renderer-golden.test.mjs.
const MODULE_GOLDENS = [
    ["styles.css", STYLES],
    ["body.html", BODY],
    ["client-core.js", CLIENT_CORE],
    ["client-routing.js", CLIENT_ROUTING],
    ["client-routers.js", CLIENT_ROUTERS],
    ["client-catalog.js", CLIENT_CATALOG],
    ["client-bench.js", CLIENT_BENCH],
    ["client-scene.js", CLIENT_SCENE],
    ["client-guide.js", CLIENT_GUIDE],
    ["client-actions.js", CLIENT_ACTIONS],
];

const html = renderHtml(FIXTURE);
writeFileSync(join(GOLDEN_DIR, "renderer.html"), html);
console.log(
    `regen-golden: wrote ${Buffer.byteLength(html, "utf8")} bytes to model-router/test/__golden__/renderer.html`
);

for (const [name, content] of MODULE_GOLDENS) {
    writeFileSync(join(GOLDEN_DIR, name), content);
    console.log(
        `regen-golden: wrote ${Buffer.byteLength(content, "utf8")} bytes to model-router/test/__golden__/${name}`
    );
}

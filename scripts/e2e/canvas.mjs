// Canvas domain: flow 7 — GET / embeds BOOT.routerToken and every client-*.mjs
// module. Issue #430 split.

import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function run(ctx) {
    const { harness, repoRoot } = ctx;
    const { check, report } = harness;
    const { base, token } = ctx;

    // ---- flow 7: canvas HTML embeds BOOT.routerToken + eager client modules;
    // on-demand chunks (#920/#942/#963) serve their own marker at /panels/<name>.js
    report(
        "7/15 GET / embeds BOOT.routerToken and eager client modules; lazy chunks serve their marker",
        await check("flow 7", async () => {
            const out = await fetch(base);
            assert.equal(out.status, 200);
            assert.match(out.headers.get("content-type") ?? "", /text\/html/);
            assert.equal(out.headers.get("cache-control"), "no-store", "the HTML is no-store (issue #107)");
            const html = await out.text();

            // The per-instance token is handed to the page through BOOT.
            assert.match(html, /const BOOT = /, "BOOT bootstrap object present");
            assert.ok(html.includes(`"routerToken":"${token}"`), "BOOT.routerToken carries the live token");

            // Discover the lazy chunks from the server registry so this check
            // never hardcodes which modules moved out of the eager bundle.
            const { panelChunkNames, panelChunkFile } = await import(
                pathToFileURL(join(repoRoot, "model-router", "server", "panels-lazy.mjs")).href
            );
            const lazyFiles = new Set(panelChunkNames().map(panelChunkFile).filter(Boolean));
            // Issue #963: a chunk may also bundle helper modules (e.g.
            // client-scene-render.mjs rides inside /panels/scene.js), so fetch
            // every chunk source once and attribute modules by content.
            const routeOf = (file) => `panels/${file.replace(/^client-/, "").replace(/\.mjs$/, "")}.js`;
            const chunkSources = new Map();
            for (const file of lazyFiles) {
                const route = routeOf(file);
                const chunk = await fetch(`${base}${route}`);
                assert.equal(chunk.status, 200, `${file} is served by its /panels/ chunk route`);
                chunkSources.set(route, await chunk.text());
            }

            // The String.raw section of each client-*.mjs starts with a unique
            // first line, which doubles as the marker.
            const dir = join(repoRoot, "model-router", "renderer");
            const { readdirSync } = await import("node:fs");
            const modules = readdirSync(dir).filter((name) => /^client-.+\.mjs$/.test(name)).sort();
            assert.ok(modules.length >= 10, `expected at least 10 client modules, found ${modules.length}`);
            let eagerCount = 0;
            let lazyCount = 0;
            for (const file of modules) {
                const mod = await import(pathToFileURL(join(dir, file)).href);
                const exported = Object.entries(mod).find(([name]) => name.startsWith("CLIENT_"))?.[1];
                assert.ok(typeof exported === "string" && exported.length, `${file} exports its CLIENT_* string`);
                const marker = exported.split("\n").map((line) => line.trim()).find((line) => line && line !== "/**");
                assert.ok(marker, `${file} has a non-empty first line`);
                // A module is lazy when it is a chunk file itself, or when its
                // body was bundled into one of the served chunks (helper
                // modules like client-scene-render.mjs, issue #963 round 2).
                let carrier = lazyFiles.has(file) ? routeOf(file) : null;
                if (!carrier) {
                    carrier = [...chunkSources.keys()].find((route) => chunkSources.get(route).includes(exported)) ?? null;
                }
                if (carrier) {
                    // Lazy chunks must stay OUT of the eager HTML: the whole
                    // module body must be absent, and served on demand at its
                    // own endpoint with its own marker. The trivial "/**"
                    // comment opener is skipped since it is not a unique marker.
                    assert.ok(!html.includes(exported), `${file} module body stays out of the eager HTML`);
                    assert.ok(chunkSources.get(carrier).includes(marker), `${file} marker served by its lazy chunk ${carrier}`);
                    lazyCount++;
                } else {
                    assert.ok(html.includes(marker), `${file} marker embedded in the HTML: ${marker.slice(0, 60)}`);
                    eagerCount++;
                }
            }
            assert.ok(lazyCount >= 1, `expected at least one lazy chunk module, found ${lazyCount}`);
            assert.ok(eagerCount >= 7, `expected at least 7 eager client modules, found ${eagerCount}`);

            // XSS floor: the renderer never trusts innerHTML with server data.
            assert.ok(!html.includes("innerHTML = BOOT"), "BOOT is not dumped through innerHTML");
        })
    );
}

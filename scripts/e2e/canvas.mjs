// Canvas domain: flow 7 — GET / embeds BOOT.routerToken and every client-*.mjs
// module. Issue #430 split.

import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function run(ctx) {
    const { harness, repoRoot } = ctx;
    const { check, report } = harness;
    const { base, token } = ctx;

    // ---- flow 7: canvas HTML embeds BOOT.routerToken + all client modules -----
    report(
        "7/15 GET / embeds BOOT.routerToken and all client-*.mjs modules",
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
            assert.ok(modules.length >= 10, `expected at least 10 client modules, found ${modules.length}`);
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
}

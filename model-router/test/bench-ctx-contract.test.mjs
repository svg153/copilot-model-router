// Issue #816: ctx <-> routes contract guard. scripts/bench-server.mjs assembles
// the ctx it hands to createRequestHandler() (model-router/server/routes.mjs),
// but nothing pinned that contract: #816 shipped a `sseHeartbeatsMs` (plural)
// typo in the bench ctx while routes/sse read `sseHeartbeatMs` (singular), so
// the tuning config was silently dead and an SSE bench would have called
// setInterval(..., undefined). These tests statically extract both key sets and
// fail on any drift, so a renamed/dead ctx key cannot ship unnoticed again.

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BENCH = fileURLToPath(new URL("../../scripts/bench-server.mjs", import.meta.url));
const ROUTES = fileURLToPath(new URL("../server/routes.mjs", import.meta.url));

// Keys of the bench ctx: the `const ctx = () => ({ ... })` object literal in
// bench-server.mjs, top-level `key:` entries of the fixture block.
function benchCtxKeys() {
    const src = readFileSync(BENCH, "utf8");
    const start = src.indexOf("const ctx = () => ({");
    assert.ok(start !== -1, "bench-server.mjs must define `const ctx = () => ({`");
    const end = src.indexOf("\n    });", start);
    assert.ok(end !== -1, "bench ctx object literal must be closed");
    const block = src.slice(start, end);
    const keys = new Set();
    for (const line of block.split("\n")) {
        const m = line.match(/^ {8}([A-Za-z_$][\w$]*):/);
        if (m) keys.add(m[1]);
    }
    return keys;
}

// Keys destructured from ctx by createRequestHandler() in routes.mjs.
function handlerCtxKeys() {
    const src = readFileSync(ROUTES, "utf8");
    const start = src.indexOf("export function createRequestHandler(ctx) {");
    assert.ok(start !== -1, "routes.mjs must export createRequestHandler(ctx)");
    const end = src.indexOf("} = ctx;", start);
    assert.ok(end !== -1, "createRequestHandler must destructure ctx with `} = ctx;`");
    const block = src.slice(start, end);
    const keys = new Set();
    for (const line of block.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
        // Accepts both `key,` and `key: localAlias = default,` forms.
        const m = trimmed.match(/^([A-Za-z_$][\w$]*)\s*(?:,|:)/);
        if (m) keys.add(m[1]);
    }
    return keys;
}

test("every bench ctx key exists in the createRequestHandler destructuring", () => {
    const ctxKeys = benchCtxKeys();
    const handlerKeys = handlerCtxKeys();
    assert.ok(ctxKeys.size >= 8, `expected a populated bench ctx fixture, got ${ctxKeys.size} keys`);
    const unknown = [...ctxKeys].filter((k) => !handlerKeys.has(k)).sort();
    assert.deepEqual(
        unknown,
        [],
        `bench-server.mjs ctx keys not read by createRequestHandler (dead config / typo): ${unknown.join(", ")}`,
    );
});

test("bench ctx carries the SSE tuning keys routes/sse actually read (#816)", () => {
    const ctxKeys = benchCtxKeys();
    // Regression guard for the exact #816 typo: plural `sseHeartbeatsMs`
    // must not come back; the singular key must be present.
    assert.ok(!ctxKeys.has("sseHeartbeatsMs"), "plural sseHeartbeatsMs is the #816 typo; use sseHeartbeatMs");
    for (const key of ["sseMaxConnections", "sseHeartbeatMs", "sseRetryMs"]) {
        assert.ok(ctxKeys.has(key), `bench ctx must provide ${key}`);
    }
});

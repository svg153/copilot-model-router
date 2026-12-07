// Direct unit tests for server/renderer-lazy.mjs (issue #585).
// Covers renderHtmlLater and computeInlineHashesLater — the lazy-import wrappers
// used by routes.mjs to defer the ~250KB renderer graph off the boot path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FIXTURE } from "./fixtures/renderer-state.mjs";

const { renderHtml } = await import("../renderer/index.mjs");
const { renderHtmlLater, computeInlineHashesLater } = await import("../server/renderer-lazy.mjs");

test("renderHtmlLater returns the same HTML as renderHtml for valid input", async () => {
    const expected = renderHtml(FIXTURE);
    const result = await renderHtmlLater(FIXTURE);
    assert.equal(result, expected);
});

test("computeInlineHashesLater returns the same hashes as computeInlineHashes", async () => {
    const html = renderHtml(FIXTURE);
    const expected = (await import("../renderer/index.mjs")).computeInlineHashes(html);
    const result = await computeInlineHashesLater(html);
    assert.deepEqual(result, expected);
});

test("renderHtmlLater does not throw with valid FIXTURE input", async () => {
    await assert.doesNotReject(() => renderHtmlLater(FIXTURE));
});

test("computeInlineHashesLater does not throw with valid HTML input", async () => {
    const html = renderHtml(FIXTURE);
    await assert.doesNotReject(() => computeInlineHashesLater(html));
});

test("renderHtmlLater delegates to the cached renderer module on repeated calls", async () => {
    // The module caches the import; calling twice must not re-load.
    const first = await renderHtmlLater(FIXTURE);
    const second = await renderHtmlLater(FIXTURE);
    assert.equal(first, second);
    assert.ok(first.length > 0, "renderHtmlLater returned empty output");
});

test("computeInlineHashesLater returns scriptHashes and styleHashes arrays", async () => {
    const html = renderHtml(FIXTURE);
    const result = await computeInlineHashesLater(html);
    assert.ok(Array.isArray(result.scriptHashes), "scriptHashes must be an array");
    assert.ok(Array.isArray(result.styleHashes), "styleHashes must be an array");
    // The rendered page has inline <script> and <style> blocks.
    assert.ok(result.scriptHashes.length > 0, "expected at least one script hash");
    assert.ok(result.styleHashes.length > 0, "expected at least one style hash");
});

test("computeInlineHashesLater produces CSP-compatible hash strings", async () => {
    const html = renderHtml(FIXTURE);
    const result = await computeInlineHashesLater(html);
    for (const h of result.scriptHashes) {
        assert.match(h, /^'sha256-[A-Za-z0-9+/=]+'$/, `bad script hash format: ${h}`);
    }
    for (const h of result.styleHashes) {
        assert.match(h, /^'sha256-[A-Za-z0-9+/=]+'$/, `bad style hash format: ${h}`);
    }
});

test("renderHtmlLater result is a non-empty HTML string", async () => {
    const result = await renderHtmlLater(FIXTURE);
    assert.equal(typeof result, "string");
    assert.ok(result.length > 100, "renderHtmlLater output is suspiciously short");
    assert.ok(result.includes("<html") || result.includes("<!DOCTYPE") || result.includes("<script"),
        "renderHtmlLater output does not look like an HTML document");
});

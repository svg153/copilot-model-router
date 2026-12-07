// Issue #616: direct unit tests for tokenMatches (model-router/server/http.mjs).
//
// Previously only exercised indirectly through the SSE/routes auth integration
// tests. These cases pin the primitive's contract directly: SHA-256 hashing
// first (so timingSafeEqual never throws, regardless of input lengths) and
// the String(value ?? "") coercion for non-string inputs.

import assert from "node:assert/strict";
import test from "node:test";
import { tokenMatches } from "../server/http.mjs";

test("equal strings match", () => {
    assert.equal(tokenMatches("secret-token", "secret-token"), true);
});

test("different strings do not match", () => {
    assert.equal(tokenMatches("secret-token-a", "secret-token-b"), false);
});

test("two empty strings match", () => {
    assert.equal(tokenMatches("", ""), true);
});

test("empty candidate against non-empty expected does not match", () => {
    assert.equal(tokenMatches("", "abc"), false);
    assert.equal(tokenMatches("abc", ""), false);
});

test("null and undefined coerce to empty string, so they match each other", () => {
    // String(value ?? "") maps both null and undefined to "".
    assert.equal(tokenMatches(null, ""), true);
    assert.equal(tokenMatches(undefined, ""), true);
    assert.equal(tokenMatches(null, undefined), true);
    assert.equal(tokenMatches(null, "token"), false);
    assert.equal(tokenMatches(undefined, "token"), false);
});

test("missing header (undefined) never matches a real token", () => {
    // The exact guard sse.mjs relies on for a request without an Authorization header.
    assert.equal(tokenMatches(undefined, "real-secret"), false);
});

test("comparison is case sensitive", () => {
    assert.equal(tokenMatches("TOKEN", "token"), false);
    assert.equal(tokenMatches("MiXeD-case", "mixed-case"), false);
});

test("whitespace is significant", () => {
    assert.equal(tokenMatches("token ", "token"), false);
    assert.equal(tokenMatches(" token", "token"), false);
    assert.equal(tokenMatches("token\n", "token"), false);
});

test("partial prefix does not match", () => {
    assert.equal(tokenMatches("sk-123", "sk-123456789"), false);
    assert.equal(tokenMatches("sk-123456789", "sk-123"), false);
});

test("long tokens with a long common prefix still compare correctly", () => {
    const prefix = "a".repeat(4096);
    assert.equal(tokenMatches(prefix + "X", prefix + "Y"), false);
    assert.equal(tokenMatches(prefix + "X", prefix + "X"), true);
});

test("non-string inputs are coerced via String() without throwing", () => {
    assert.equal(tokenMatches(123, "123"), true);
    assert.equal(tokenMatches(123, 123), true);
    assert.equal(tokenMatches(123, 124), false);
    assert.equal(tokenMatches(true, "true"), true);
});

test("mismatched lengths never throw (hashing fixes digest length)", () => {
    // timingSafeEqual would throw on differently sized buffers; the SHA-256
    // pre-hash guarantees both digests are 32 bytes.
    assert.doesNotThrow(() => tokenMatches("x".repeat(1), "y".repeat(100000)));
    assert.doesNotThrow(() => tokenMatches("", "z".repeat(65536)));
});


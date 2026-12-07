// Issue #144: the machine-local error log must not carry full stack traces or
// absolute paths by default — only "<name>: <message>" with paths scrubbed.
// MODEL_ROUTER_DEBUG_STACK=1 explicitly opts back into the full stack.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { assertNoPathLeak, removeTempDir } from "./suite-helpers.mjs";

// Same isolation convention as the other suites: COPILOT_HOME before the import.
const home = await mkdtemp(join(tmpdir(), "model-router-144-"));
process.env.COPILOT_HOME = home;
const { formatErrorForLog, scrubPaths, redactToken, debugStacksEnabled } = await import("../server.mjs");

after(async () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    await removeTempDir(home);
});

const WIN_MARKER = "C:\\Users\\tester\\secrets\\router-token.json";
const POSIX_MARKER = "/home/tester/.copilot/extensions/model-router/artifacts/routing.json";

function makeError(name, message) {
    const error = new Error(message);
    error.name = name;
    return error;
}

test("default log line is name + message, never the stack", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    assert.equal(debugStacksEnabled(), false);
    const error = makeError("TypeError", "boom");
    const line = formatErrorForLog(error);
    assert.equal(line, "TypeError: boom");
    assert.doesNotMatch(line, /\n\s*at /, "default log must not contain stack frames");
    assertNoPathLeak(line, "default log");
    // The real stack of this error embeds repo/temp absolute paths; it must be
    // gone from the default line but present on the error itself.
    assert.match(error.stack ?? "", /\n\s*at /);
});

test("absolute paths inside the message are scrubbed by default", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    const winLine = formatErrorForLog(
        makeError("Error", `ENOENT: no such file or directory, open '${WIN_MARKER}'`)
    );
    assert.ok(!winLine.includes(WIN_MARKER), "Windows path leaked into the log line");
    assertNoPathLeak(winLine, "windows-path log");
    assert.ok(winLine.includes("<path>"), "scrubbed path marker missing");

    const posixLine = formatErrorForLog(makeError("Error", `cannot read ${POSIX_MARKER}`));
    assert.ok(!posixLine.includes(POSIX_MARKER), "POSIX path leaked into the log line");
    assertNoPathLeak(posixLine, "posix-path log");
});

test("URLs and prose are not mistaken for paths", () => {
    assert.equal(
        scrubPaths("fetch failed for https://example.com/api/v1/models at time: 12:30"),
        "fetch failed for https://example.com/api/v1/models at time: 12:30"
    );
});

// Issue #197: the SSE token used to travel as a ?token= query param (EventSource
// cannot send headers), so a request URL quoted by a failure — fetch/URL errors
// embed the href they were given — would otherwise copy the per-instance secret
// into the machine-local log. #467 moved the token to the Authorization header,
// but the redaction stays: old logs and stray probes may still quote ?token=.
// Redaction keeps the shape, never the value.
const SSE_SECRET = "0f1e2d3c4b5a69788796a5b4c3d2e1f0";

test("?token= query params are redacted from every log line (#197)", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    const line = formatErrorForLog(
        makeError("Error", `stream open failed for http://127.0.0.1:59999/events?token=${SSE_SECRET}&x=1`)
    );
    assert.ok(!line.includes(SSE_SECRET), "the SSE token leaked into the log line");
    assert.ok(line.includes("token=<redacted>"), "the redaction keeps the line diagnosable");
    assert.ok(line.includes("&x=1"), "the rest of the URL survives");

    // Also covered: a second (&token=) param and the debug-stack branch.
    assert.ok(
        !formatErrorForLog(makeError("Error", `retry /events&token=${SSE_SECRET}`)).includes(SSE_SECRET),
        "&token= variant leaked"
    );
    process.env.MODEL_ROUTER_DEBUG_STACK = "1";
    try {
        const stackError = makeError("Error", "x");
        stackError.stack = `Error: x\n    at f (http://127.0.0.1/events?token=${SSE_SECRET})`;
        const stackLine = formatErrorForLog(stackError);
        assert.ok(!stackLine.includes(SSE_SECRET), "the opt-in stack leaked the token");
        assert.match(stackLine, /at f \(http:\/\/127\.0\.0\.1\/events\?token=<redacted>\)/);
    } finally {
        delete process.env.MODEL_ROUTER_DEBUG_STACK;
    }
});

test("redactToken only touches token query params", () => {
    assert.equal(redactToken("GET /events 403"), "GET /events 403");
    assert.equal(redactToken("X-Router-Token header rejected"), "X-Router-Token header rejected");
    assert.equal(redactToken(`/events?TOKEN=${SSE_SECRET}`), "/events?TOKEN=<redacted>", "case-insensitive");
    assert.equal(redactToken(null), "");
});

test("MODEL_ROUTER_DEBUG_STACK=1 restores the full stack", () => {
    process.env.MODEL_ROUTER_DEBUG_STACK = "1";
    try {
        assert.equal(debugStacksEnabled(), true);
        const error = makeError("RangeError", "post-persist push failed");
        const line = formatErrorForLog(error);
        assert.ok(line.startsWith("RangeError: post-persist push failed"));
        assert.ok(line.includes(error.stack), "flag on must append the original stack");
        assert.match(line, /\n\s*at /);
    } finally {
        delete process.env.MODEL_ROUTER_DEBUG_STACK;
    }
});

test("the flag is read at call time, not import time", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    const error = makeError("Error", "x");
    assert.ok(!formatErrorForLog(error).includes(error.stack));
    process.env.MODEL_ROUTER_DEBUG_STACK = "1";
    try {
        assert.ok(formatErrorForLog(error).includes(error.stack));
    } finally {
        delete process.env.MODEL_ROUTER_DEBUG_STACK;
    }
    assert.ok(!formatErrorForLog(error).includes(error.stack), "flag off again");
});

test("error without message logs just the name", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    const error = new Error();
    assert.equal(formatErrorForLog(error), "Error");
});

test("non-error values fall back to their string form", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    assert.equal(formatErrorForLog("plain failure"), "Error: plain failure");
    assert.equal(formatErrorForLog(undefined), "Error");
});

// Issue #144: the machine-local error log must not carry full stack traces or
// absolute paths by default — only "<name>: <message>" with paths scrubbed.
// MODEL_ROUTER_DEBUG_STACK=1 explicitly opts back into the full stack.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { assertNoPathLeak, removeTempDir } from "./suite-helpers.mjs";

// Same isolation convention as the other suites: COPILOT_HOME before the import.
const home = await mkdtemp(join(tmpdir(), "model-router-144-"));
process.env.COPILOT_HOME = home;
const { formatErrorForLog, scrubPaths, debugStacksEnabled } = await import("../server.mjs");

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
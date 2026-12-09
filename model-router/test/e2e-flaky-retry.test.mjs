// Issue #859: unit coverage for the bounded retry wrapper used by the e2e
// orchestrator (scripts/e2e/retry.mjs). The contract pinned here:
//
//   - retry ONLY on the known-flaky signature (EPERM/EBUSY on a temp path),
//   - never retry assertion failures or other errnos,
//   - log the attempt count on retry and on exhaustion (visible failures),
//   - stay bounded at 2 attempts and rethrow the final error.
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_ATTEMPTS, TRANSIENT_CODES, isKnownFlaky, withFlakyRetry } from "../../scripts/e2e/retry.mjs";

const TEMP = "C:\\Users\\test\\AppData\\Local\\Temp\\model-router-e2e-abc";

function transientError(code, message = `${code}: transient fs error, unlink '${TEMP}\\routing.json'`) {
    const error = new Error(message);
    error.code = code;
    error.path = `${TEMP}\\routing.json`;
    error.syscall = "unlink";
    return error;
}

function collectLog() {
    const lines = [];
    return { lines, log: (line) => lines.push(line) };
}

test("isKnownFlaky matches only transient codes on the run's temp paths", () => {
    assert.ok(isKnownFlaky(transientError("EPERM"), [TEMP]));
    assert.ok(isKnownFlaky(transientError("EBUSY"), [TEMP]));
    // Wrong temp dir: not this run's flake.
    assert.equal(isKnownFlaky(transientError("EPERM"), ["D:\\other-temp"]), false);
    // Transient code but ENOENT/EACCES/etc. never match.
    assert.equal(isKnownFlaky(transientError("ENOENT"), [TEMP]), false);
    assert.equal(isKnownFlaky(transientError("EACCES"), [TEMP]), false);
    // Assertion failures never match, even with a transient code.
    const assertion = Object.assign(new Error("expected ok"), { name: "AssertionError", code: "EPERM" });
    assert.equal(isKnownFlaky(assertion, [TEMP]), false);
    assert.equal(isKnownFlaky(null, [TEMP]), false);
    // With no temp paths known, the code alone decides.
    assert.ok(isKnownFlaky(transientError("EPERM"), []));
});

test("withFlakyRetry re-runs a flow on EPERM/EBUSY over a temp path and returns its result", async () => {
    let calls = 0;
    const { lines, log } = collectLog();
    const result = await withFlakyRetry(
        "persistence",
        async () => {
            calls += 1;
            if (calls === 1) throw transientError("EPERM");
            return "restart-entry";
        },
        { attempts: 2, delayMs: 1, tempPaths: [TEMP], log }
    );
    assert.equal(result, "restart-entry");
    assert.equal(calls, 2);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /flow "persistence" hit transient EPERM .*attempt 1\/2/);
});

test("withFlakyRetry never retries errors outside the known-flaky signature", async () => {
    // EPERM on a path that is not one of the run's temp dirs.
    let outsideCalls = 0;
    const outside = Object.assign(new Error("EPERM: operation not permitted, unlink 'D:\\repo\\file'"), {
        code: "EPERM",
        syscall: "unlink",
    });
    await assert.rejects(
        withFlakyRetry(
            "routers",
            async () => {
                outsideCalls += 1;
                throw outside;
            },
            { attempts: 3, delayMs: 1, tempPaths: [TEMP], log: () => {} }
        ),
        /EPERM/
    );
    assert.equal(outsideCalls, 1);

    // Non-transient errno (ENOSPC) is a real failure, not a flake.
    let spaceCalls = 0;
    await assert.rejects(
        withFlakyRetry(
            "gaps",
            async () => {
                spaceCalls += 1;
                throw transientError("ENOSPC");
            },
            { attempts: 3, delayMs: 1, tempPaths: [TEMP], log: () => {} }
        ),
        /ENOSPC/
    );
    assert.equal(spaceCalls, 1);

    // Assertion failures are never retried either (the harness swallows most,
    // but the wrapper must not mask them if one propagates).
    let assertCalls = 0;
    await assert.rejects(
        withFlakyRetry(
            "basics",
            async () => {
                assertCalls += 1;
                throw Object.assign(new Error("expected 200, got 500"), { name: "AssertionError" });
            },
            { attempts: 3, delayMs: 1, tempPaths: [TEMP], log: () => {} }
        ),
        /expected 200/
    );
    assert.equal(assertCalls, 1);
});

test("withFlakyRetry is bounded: exhaustion rethrows and logs the persistent failure", async () => {
    let calls = 0;
    const { lines, log } = collectLog();
    await assert.rejects(
        withFlakyRetry(
            "bulk-lifecycle",
            async () => {
                calls += 1;
                throw transientError("EBUSY");
            },
            { attempts: MAX_ATTEMPTS, delayMs: 1, tempPaths: [TEMP], log }
        ),
        /EBUSY/
    );
    assert.equal(calls, MAX_ATTEMPTS);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /flow "bulk-lifecycle" hit transient EBUSY .*attempt 1\/2/);
    assert.match(lines[1], /flow "bulk-lifecycle" still failing after 2\/2 attempt\(s\) .*EBUSY/);
});

test("withFlakyRetry passes a clean flow through untouched", async () => {
    const { lines, log } = collectLog();
    const result = await withFlakyRetry("sse", async () => 42, { delayMs: 1, tempPaths: [TEMP], log });
    assert.equal(result, 42);
    assert.deepEqual(lines, []);
});

test("the flaky signature stays a closed set (EPERM/EBUSY only)", () => {
    assert.deepEqual([...TRANSIENT_CODES], ["EPERM", "EBUSY"]);
    assert.equal(MAX_ATTEMPTS, 2);
});

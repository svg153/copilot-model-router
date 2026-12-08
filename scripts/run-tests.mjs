// Cross-platform test runner (issue #462).
// Sets NODE_ENV=test before spawning the test process so the double-gated
// fs-injection and fsync seams in atomic-write.mjs activate correctly.
// Without this, COPILOT_ROUTER_FS_INJECTION=1 alone is no longer sufficient —
// the seams also require NODE_ENV === "test".
//
// Usage: node scripts/run-tests.mjs [node-args...] [test-files...]
// Example: node scripts/run-tests.mjs --test "model-router/test/**/*.test.mjs"
// Note: pass a quoted glob, not a bare directory — Node 22 (GitHub Actions
// runners) treats a bare directory as a single file and fails with
// "Cannot find module" (issue #734). Newer Node versions mask this locally.
process.env.NODE_ENV = "test";

const { spawn } = await import("node:child_process");
const { writeSync } = await import("node:fs");
const args = process.argv.slice(2);
const child = spawn(process.execPath, args, {
    stdio: "inherit",
    env: process.env,
});

child.on("exit", (code, signal) => {
    if (code !== null) {
        process.exit(code);
    }
    if (signal) {
        // The OS killed the test process (OOM, SIGSEGV, ...). Exiting 0 here
        // would leave CI green with a dead suite (issue #812), so treat a
        // signal death as failure — same contract as run-tests-isolated.mjs.
        // writeSync (not process.stderr.write) so the message survives
        // process.exit even when stderr is a pipe with buffered async writes.
        writeSync(2, `Test process died from signal ${signal}; exiting 1.\n`);
        process.exit(1);
    }
    process.exit(0);
});
child.on("error", (err) => {
    console.error("Failed to start test process:", err);
    process.exit(1);
});

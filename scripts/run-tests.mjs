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
const args = process.argv.slice(2);
const child = spawn(process.execPath, args, {
    stdio: "inherit",
    env: process.env,
});

child.on("exit", (code) => process.exit(code ?? 0));
child.on("error", (err) => {
    console.error("Failed to start test process:", err);
    process.exit(1);
});

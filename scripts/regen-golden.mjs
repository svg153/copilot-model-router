#!/usr/bin/env node
// Deprecated alias for scripts/update-goldens.mjs (issue #261).
//
// `npm run regen-golden` used to rewrite model-router/test/__golden__
// unconditionally, which is exactly the uncontrolled path issue #261 asks to
// remove. Every argument is forwarded to the guarded script, so this command
// keeps working but now refuses to write without explicit confirmation:
//
//   npm run regen-golden -- --yes      # same as before, but deliberate
//   npm run regen-golden -- --check    # verify the pins, never write
//
// Prefer `npm run goldens:update -- --yes` / `npm run goldens:check`.
console.warn(
    "regen-golden: deprecated alias (issue #261); use `npm run goldens:update -- --yes` " +
        "or `npm run goldens:check` instead"
);

const { main } = await import("./update-goldens.mjs");
try {
    const code = await main({ argv: process.argv.slice(2), env: process.env });
    if (code !== 0) process.exitCode = code;
} catch (error) {
    console.error(`regen-golden: ${error?.message ?? error}`);
    process.exitCode = 1;
}

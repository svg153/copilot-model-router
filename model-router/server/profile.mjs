// Issue #309: opt-in startup profiler for the loopback server.
//
// Everything here is inert unless COPILOT_ROUTER_PROFILE_STARTUP=1 is set in
// the environment BEFORE startServer() runs (the flag is read per call, so a
// parent process can toggle it between boots). When enabled, each mark() emits
// one stderr line with the cumulative time since this module was loaded and
// the delta since the previous mark, which is what scripts/
// profile-server-startup.mjs parses to build the startup report.
//
// stderr (not stdout) because the extension channel owns stdout semantics
// elsewhere in the codebase, and the profiler must never interfere with it.
// When disabled, mark() is a no-op and no timers or allocations are added to
// the boot path.

import { performance } from "node:perf_hooks";

import { readFlag } from "../routing/env.mjs";

/** Environment flag that turns startup profiling on (exact value "1"). */
export const PROFILE_FLAG = "COPILOT_ROUTER_PROFILE_STARTUP";

// Captured at import time: with server.mjs importing this module statically,
// this is effectively "start of the server entry point's own evaluation", the
// earliest boot-stage anchor available without touching the canvas process.
const MODULE_LOADED_AT = performance.now();

/** True when COPILOT_ROUTER_PROFILE_STARTUP=1 is currently set. */
export function profileStartupEnabled() {
    return readFlag(PROFILE_FLAG);
}

/**
 * Create a boot-stage profiler. Read the flag at creation time so tests and
 * the profiling script can flip the env var between startServer() calls.
 */
export function createStartupProfiler() {
    const enabled = profileStartupEnabled();
    if (!enabled) return { enabled: false, mark() {} };
    let previous = MODULE_LOADED_AT;
    return {
        enabled: true,
        mark(stage) {
            const now = performance.now();
            process.stderr.write(
                `model-router startup profile: ${stage} total=${(now - MODULE_LOADED_AT).toFixed(1)}ms delta=${(now - previous).toFixed(1)}ms\n`
            );
            previous = now;
        },
    };
}

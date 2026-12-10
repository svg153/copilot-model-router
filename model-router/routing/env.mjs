// Centralized environment-variable schema, defaults, and validation.
// Issue #495: this is the ONLY module in the runtime that reads process.env.
// Every other module goes through readEnv / readFlag / isTestEnv below, so the
// whole configuration surface (names, defaults, criticality) lives in one table.

import { join } from "node:path";
import { homedir } from "node:os";

/**
 * One entry per environment variable the runtime understands.
 *  - default: explicit value used when the variable is unset or empty.
 *  - critical: when true and the variable is missing, warn once on stdout.
 *  - eager: snapshotted into the `env` object below via lazy getters;
 *    consumers (constants.mjs) resolve them once at their own import time.
 *    Everything else is read per call so tests and the parent process can
 *    flip flags between boots.
 */
export const ENV_SCHEMA = {
    COPILOT_HOME: { default: () => join(homedir(), ".copilot"), eager: true },
    // Without it the out-of-box cheap-routing default has no provider (defaults.mjs).
    MODEL_ROUTER_PROVIDER_ID: { default: () => "", eager: true, critical: true },
    MODEL_ROUTER_PROVIDER_LABEL: { default: () => "", eager: true },
    // Issue #643: provider kill-switch. Comma/space-separated provider ids
    // excluded from the catalog and pin suggestions (catalog.mjs). Read per
    // call, so flipping it takes effect on the next catalog fetch without a
    // redeploy — the graceful-degradation path.
    MODEL_ROUTER_DISABLED_PROVIDERS: { default: () => "" },
    // Issue #919: opt-in latency probe kill-switch for failover ordering
    // (LiteLLM-router style). Default OFF ("0"/unset): the failover chain
    // keeps its static fallbackOrder. Read per call by failover-latency.mjs
    // via readFlag, so flipping it takes effect without a redeploy.
    MODEL_ROUTER_LATENCY_PROBE: { default: () => "0" },
    MODEL_ROUTER_DEBUG_STACK: { default: () => "0" },
    COPILOT_ROUTER_PROFILE_STARTUP: { default: () => "0" },
    COPILOT_ROUTER_FSYNC: { default: () => "0" },
    COPILOT_ROUTER_FS_INJECTION: { default: () => "0" },
    COPILOT_ROUTER_TMP_GC_MS: { default: () => "120000" },
    // Issue #751: sliding-window budget (requests per minute) applied to every
    // token-guarded POST. Parsed by http.mjs resolveRateLimitPerMin; an invalid
    // or non-positive value falls back to the default. Read per call so tests
    // can flip it between boots.
    ROUTER_RATE_LIMIT_PER_MIN: { default: () => "300" },
    // Issue #814: JSON override of DEFAULT_ROUTE_RATE_LIMITS (per-route GET
    // budgets). Parsed by http.mjs resolveRouteRateLimits; anything but a
    // JSON object of path -> non-negative integer falls back to the frozen
    // default with a warning. A 0 value is the per-route kill-switch
    // (that pathname stays ungated). Read per call so tests can flip it.
    ROUTE_RATE_LIMITS_JSON: { default: () => "" },
    // Issue #814: cap on the per-router metrics map (persistence/history.mjs).
    // Resolved by resolveRouterMetricsMaxRouters; an invalid value falls back
    // to the default (200) with a warning, matching the #751 pattern.
    ROUTER_METRICS_MAX_ROUTERS: { default: () => "200" },
    // Issue #898: cap on the persisted routing decision history
    // (persistence/history-store.mjs). Resolved by
    // resolveRoutingHistoryMaxEntries; an invalid or non-positive value falls
    // back to the default (500) with a warning, matching the #814 pattern.
    // FIFO rotation drops the oldest entries past the cap. Read per call so
    // tests can flip it between boots.
    ROUTING_HISTORY_MAX_ENTRIES: { default: () => "500" },
    // Issue #961: cap on the persisted latency-probe sample history
    // (persistence/latency-history-store.mjs), which feeds the trend column of
    // GET /compare/models. Resolved by resolveLatencyHistoryMaxSamples; an
    // invalid or non-positive value falls back to the default (500) with a
    // warning, matching the #898 pattern. FIFO rotation drops the oldest
    // samples past the cap.
    MODEL_ROUTER_LATENCY_HISTORY_MAX: { default: () => "500" },
    // Issue #764: DoS caps for the bulk routers import (POST /routers/import-bulk).
    // Max items per request and max payload size in bytes; resolved per call by
    // server/profiles.mjs resolveBulkImportCaps, which falls back to the default
    // for missing/invalid/non-positive values. Issue #791: the 2 MiB payload cap
    // bounds direct module/bulk invocations — over HTTP readBody already rejects
    // bodies above MAX_BODY_BYTES (256 KiB) first — so it must stay >=
    // MAX_BODY_BYTES (see the note in server/profiles.mjs and
    // test/bulk-cap-coherence.test.mjs).
    ROUTER_BULK_IMPORT_MAX_ITEMS: { default: () => "200" },
    ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES: { default: () => "2097152" },
    NODE_ENV: { default: () => "" },
};

const warned = new Set();

function warnIfMissing(name) {
    if (warned.has(name)) return;
    warned.add(name);
    process.stdout.write(
        `[model-router] warning: ${name} is not set; using default "${ENV_SCHEMA[name].default()}".\n`
    );
}

/** Value of `name`, or its schema default when unset or empty. Unknown names pass through. */
export function readEnv(name) {
    const raw = process.env[name];
    const entry = ENV_SCHEMA[name];
    if (entry && (raw === undefined || raw === "")) {
        if (entry.critical) warnIfMissing(name);
        return entry.default();
    }
    return raw ?? "";
}

/** True only when the variable is exactly "1" (read per call, never cached). */
export function readFlag(name) {
    return readEnv(name) === "1";
}

/** True when NODE_ENV === "test" — the second gate of the test-only seams (#462). */
export function isTestEnv() {
    return readEnv("NODE_ENV") === "test";
}

/** Values, resolved on first access (lazy getters). Consumers snapshot at
 * import time (e.g. `const COPILOT_HOME = env.COPILOT_HOME`), so tests
 * that mutate `process.env` before the dynamic import still see updated
 * values — see issue #495. */
export const env = {
    get COPILOT_HOME() { return readEnv("COPILOT_HOME"); },
    get MODEL_ROUTER_PROVIDER_ID() { return readEnv("MODEL_ROUTER_PROVIDER_ID"); },
    get MODEL_ROUTER_PROVIDER_LABEL() { return readEnv("MODEL_ROUTER_PROVIDER_LABEL"); },
};

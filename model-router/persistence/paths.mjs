// Persistence paths (issue #200, extracted verbatim from routing-persistence.mjs).
//
// Single source of the on-disk layout derived from COPILOT_HOME. Every other
// persistence submodule imports its directories and marker names from here, so
// the whole tree reads and writes exactly the same paths. Kept free of any fs
// import so it stays a leaf the whole DAG can depend on without a cycle.

import { join } from "node:path";

import { COPILOT_HOME } from "../routing-core.mjs";

export const ARTIFACT_DIR = join(COPILOT_HOME, "extensions", "model-router", "artifacts");
export const ROUTING_FILE = join(ARTIFACT_DIR, "routing.json");
export const ROUTING_BAK_FILE = `${ROUTING_FILE}.bak`;
/**
 * Issue #843: quarantine for a routing.json that fails to parse. Written right
 * before any write would replace the corrupt bytes, so corruption is never
 * destroyed without an explicit copy the user can inspect and restore from.
 */
export const ROUTING_CORRUPT_FILE = `${ROUTING_FILE}.corrupt`;

/**
 * Issue #898: the persisted routing decision history — an append-only, capped
 * log of every landed mutation. persistence/history-store.mjs rewrites it
 * atomically after each append and restores it at server boot, so the log
 * survives restarts.
 */
export const ROUTING_HISTORY_FILE = join(ARTIFACT_DIR, "routing-history.json");
/**
 * Issue #898: quarantine for a routing-history.json that fails to parse,
 * following the #843 pattern: the corrupt bytes are copied here before the
 * next append overwrites them, so nothing is destroyed without an inspectable
 * copy.
 */
export const ROUTING_HISTORY_CORRUPT_FILE = `${ROUTING_HISTORY_FILE}.corrupt`;

/**
 * Issue #961: the persisted latency-probe sample history — a capped ring of
 * every recorded probe measurement ({ at, model, latencyMs }).
 * persistence/latency-history-store.mjs rewrites it atomically after each
 * recorded probe run and restores it at server boot, so the samples survive
 * restarts and the comparator can show a real trend.
 */
export const LATENCY_HISTORY_FILE = join(ARTIFACT_DIR, "latency-history.json");
/**
 * Issue #961: quarantine for a latency-history.json that fails to parse,
 * following the #843 pattern: the corrupt bytes are copied here before the
 * next rewrite overwrites them, so nothing is destroyed without an
 * inspectable copy.
 */
export const LATENCY_HISTORY_CORRUPT_FILE = `${LATENCY_HISTORY_FILE}.corrupt`;

export const ROUTERS_DIR = join(COPILOT_HOME, "extensions", "model-router", "routers");
export const ROUTERS_BAK_DIR = `${ROUTERS_DIR}.bak`;

/**
 * Sidecar that marks the last mutation as a rename (issue #146). Deliberately
 * without the .json extension so readRouterFiles ignores it; undoRouters uses it
 * to remove the file a rename created, which the backup swap alone cannot delete
 * (the new name has no counterpart in the snapshot).
 */
export const RENAME_MARKER = ".last-rename";

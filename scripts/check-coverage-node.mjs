#!/usr/bin/env node
// Guard #412: `npm run test:coverage` passes the suite as a quoted glob
// ("model-router/test/**/*.test.mjs"). Node >= 21 expands that glob itself;
// Node 20 does not and fails with a confusing MODULE_NOT_FOUND instead of a
// useful error. This guard runs before the coverage command and exits with a
// clear, actionable message when the Node major version is too old.
//
// Usage (invoked from the package.json script):
//   node scripts/check-coverage-node.mjs

import { fileURLToPath } from "node:url";

/** Minimum Node major version that expands the coverage glob. */
export const MIN_NODE_MAJOR = 21;

/**
 * Returns the guard error message for `version` (e.g. "v20.11.1"), or null
 * when the version is acceptable. Exported for tests so the guard can be
 * exercised with simulated versions without changing the real runtime.
 */
export function coverageNodeGuardMessage(version) {
  const match = /^v?(\d+)/.exec(String(version ?? ""));
  const major = match ? Number(match[1]) : NaN;
  if (Number.isFinite(major) && major >= MIN_NODE_MAJOR) return null;
  const detected = match
    ? `Node major ${major}`
    : `unrecognized Node version "${version}"`;
  return [
    `test:coverage requires Node >= ${MIN_NODE_MAJOR} (glob expansion);`,
    `detected ${detected} (${version}).`,
    "Node 20 does not expand \"model-router/test/**/*.test.mjs\" and fails",
    "with MODULE_NOT_FOUND. Switch to Node 22+ (e.g. `nvm use 22`) and",
    "rerun `npm run test:coverage`.",
  ].join(" ");
}

// Run the guard only when executed directly (not when imported by tests).
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const message = coverageNodeGuardMessage(process.version);
  if (message) {
    console.error(`check-coverage-node: ${message}`);
    process.exit(1);
  }
}

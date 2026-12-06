// Shared runtime context for the data-build pipeline (issue #446 split).
//
// Holds the pieces every step needs but that must be a single instance across
// the process: the resolved output path, the repo root, the SHA-256 helper, the
// per-run download digest map, and the log sink. ESM modules are singletons, so
// the DOWNLOADS map populated by fetch.mjs is the same object write.mjs reads
// when it stamps the manifest — that is why this lives in its own module rather
// than being re-created per step.
//
// Path note: this file sits at scripts/build-data/context.mjs, two levels below
// the repo root, so REPO_ROOT walks up twice. The orchestrator
// scripts/build-data.mjs stays one level up and delegates to these values.

import { dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isWithinDir } from "../lib/path-contained.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..", "..");
// Config-supplied output path is resolved to an absolute path against the repo
// root so a relative MODEL_ROUTER_DATA_OUT can never make the build write (or a
// later verify read) relative to an arbitrary cwd. Containment inside the repo
// is enforced by the build entry point (see the orchestrator main); --verify
// deliberately points OUT_FILE at throwaway dirs to exercise the missing-
// manifest path.
export const OUT_FILE = resolve(
    REPO_ROOT,
    process.env.MODEL_ROUTER_DATA_OUT || join("model-router", "data", "models-enriched.json")
);

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
// sha256 of every third-party payload downloaded during this run, keyed by URL.
export const DOWNLOADS = new Map();

export const log = (...args) => console.log(...args);

/** Repo-root-relative posix path for manifest keys (absolute when outside). */
export function manifestKey(filePath) {
    if (!isWithinDir(REPO_ROOT, filePath)) return filePath;
    return relative(REPO_ROOT, filePath).split("\\").join("/");
}

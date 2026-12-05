// Shared path-containment helpers (issue #372).
//
// Previously two divergent copies existed: `isWithinRepo` in
// scripts/check-links.mjs (a pre-resolved, case-sensitive `startsWith`) and
// `isWithinDir` in scripts/build-data.mjs (a resolved `relative`-based test).
// This module is the single source of truth and keeps the robust semantics of
// `isWithinDir`:
//
//   * Both sides are fully resolved first, so interior traversal such as
//     `base/foo/../../outside` normalises away and is correctly reported as
//     outside.
//   * The escape test uses the platform separator (`..` + sep, or a bare `..`)
//     and rejects an absolute `relative()` result, so a legitimate sibling
//     entry literally named `..cache` is not misread as an escape, and a path
//     on another drive/root (Windows) is rejected too.
//   * On win32 the comparison is case-insensitive (per the existing repo
//     convention), so `C:\Foo` contains `c:\foo\bar`.

import { isAbsolute, relative, resolve, sep } from "node:path";

const IS_WIN = process.platform === "win32";

/**
 * True when `target` resolves to a location contained inside `baseDir` (the
 * directory itself counts as contained).
 */
export function isWithinDir(baseDir, target) {
    let base = resolve(baseDir);
    let tgt = resolve(target);
    if (IS_WIN) {
        base = base.toLowerCase();
        tgt = tgt.toLowerCase();
    }
    const rel = relative(base, tgt);
    if (rel === "") return true;
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Back-compatible name used by scripts/check-links.mjs, where the containment
 * check is written as "is this already-resolved path inside the repo root?".
 * Equivalent to `isWithinDir(root, resolved)`.
 */
export function isWithinRepo(resolved, root) {
    return isWithinDir(root, resolved);
}

/**
 * Resolve a config-supplied path to an absolute path and fail loudly when it
 * escapes `baseDir`. Used for every input/output the caller can point at from
 * config so a hostile or mistyped path is rejected before any file I/O, with a
 * clear message and (via the entry-point catch) a non-zero exit code.
 */
export function resolveContained(unsafePath, baseDir, label) {
    const absolute = resolve(baseDir, unsafePath);
    if (!isWithinDir(baseDir, absolute)) {
        throw new Error(`${label} path escapes its expected directory: "${unsafePath}" (resolved to ${absolute})`);
    }
    return absolute;
}

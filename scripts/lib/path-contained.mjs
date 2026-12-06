// Shared path-containment helpers (issues #372, #373).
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
//   * Symlinks are resolved via `fs.realpathSync` so that a symlink pointing
//     outside the repo cannot alias an external path past the containment
//     check (issue #373).  When a path does not yet exist (partial builds),
//     we fall back to lexical `resolve` so valid workflows are not blocked.
//   * The escape test uses the platform separator (`..` + sep, or a bare `..`)
//     and rejects an absolute `relative()` result, so a legitimate sibling
//     entry literally named `..cache` is not misread as an escape, and a path
//     on another drive/root (Windows) is rejected too.
//   * On win32 the comparison is case-insensitive (per the existing repo
//     convention), so `C:\Foo` contains `c:\foo\bar`.

import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";

const IS_WIN = process.platform === "win32";

/**
 * Resolve a path to its real (symlink-resolved) location when it exists;
 * when the full path does not exist (partial builds, leaf artefacts), walk
 * up to the nearest existing ancestor, realpath that, then re-join the
 * remaining segments.  This catches symlink traversal even when the leaf
 * path does not yet exist on disk (issue #373).  If no existing ancestor is
 * found, fall back to plain lexical resolve().
 */
function resolved(p) {
    const start = resolve(p);
    let cur = start;
    const tail = [];
    for (;;) {
        if (existsSync(cur)) {
            let real = cur;
            try {
                real = realpathSync(cur);
            } catch {
                /* keep lexical resolution of the found ancestor */
            }
            for (let i = tail.length - 1; i >= 0; i -= 1) {
                real = join(real, tail[i]);
            }
            return real;
        }
        const parent = dirname(cur);
        if (parent === cur) {
            return start; // filesystem root without existing ancestor
        }
        tail.push(basename(cur));
        cur = parent;
    }
}

/**
 * True when `target` resolves to a location contained inside `baseDir` (the
 * directory itself counts as contained).
 *
 * Both sides are resolved via `fs.realpathSync` so that interior symlinks
 * cannot alias an external path past the containment check.  When either
 * path does not exist on disk (partial builds, new artefacts), we fall back
 * to the plain `resolve` lexical normalisation — the escape test is still
 * effective for obvious `..` traversal, and we avoid failing valid workflows
 * that reference paths which will exist once the build finishes.
 */
export function isWithinDir(baseDir, target) {
    let base = resolved(baseDir);
    let tgt = resolved(target);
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
    // When the resolved target exists on disk, prefer its realpath so that
    // downstream callers receive a canonical symlink-free path.  Fall back
    // to the lexical absolute path when the target doesn't exist yet.
    try {
        if (existsSync(absolute)) {
            return realpathSync(absolute);
        }
    } catch {
        // ignore — fall through to lexical path
    }
    return absolute;
}

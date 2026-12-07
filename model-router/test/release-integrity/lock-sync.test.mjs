// Domain: lockfile sync — package-lock.json must never lag behind package.json.
// Issue #515: the release bot bumped only package.json, leaving the lock several
// releases behind (1.0.152 vs 1.0.155). Both version fields are checked: the
// root "version" and packages[""].version.
// Issue #538: a lockfile without the root packages[""] entry used to crash the
// drift assertion with a TypeError; guard first and fail with a clear message.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./helpers.mjs";

const LOCK = join(REPO_ROOT, "package-lock.json");
const LOCK_SKIP = existsSync(LOCK)
    ? false
    : "installed copy: package-lock.json is not present (repo-only test)";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const FIX = "run `npm install --package-lock-only` to resync, and keep the "
    + "release bump step (release.yml) rewriting both fields";

export const MISSING_ROOT_MSG =
    'lockfile missing root packages[""] entry — invalid lockfileVersion or '
    + "corrupted lockfile; regenerate with `npm install --package-lock-only`";

// Issue #538: never dereference lock.packages[""] directly — a lockfile that
// lacks the root entry (bad lockfileVersion, truncated or hand-edited file)
// must fail with this clear assertion instead of a TypeError.
export function assertRootPackageVersion(lock, pkgVersion) {
    const root = lock && lock.packages && lock.packages[""];
    assert.ok(root, MISSING_ROOT_MSG);
    assert.equal(root.version, pkgVersion,
        `package-lock.json packages[""].version ${root.version} drifted from package.json ${pkgVersion} — ${FIX}`);
}

test("package-lock.json root version matches package.json (issue #515)", { skip: LOCK_SKIP }, () => {
    const pkg = readJson(join(REPO_ROOT, "package.json"));
    const lock = readJson(LOCK);
    assert.equal(lock.version, pkg.version,
        `package-lock.json root version ${lock.version} drifted from package.json ${pkg.version} — ${FIX}`);
});

test('package-lock.json packages[""].version matches package.json (issue #515)', { skip: LOCK_SKIP }, () => {
    const pkg = readJson(join(REPO_ROOT, "package.json"));
    const lock = readJson(LOCK);
    assertRootPackageVersion(lock, pkg.version);
});

test('lockfile without packages[""] fails with a clear assertion, not a TypeError (issue #538)', () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-sync-538-"));
    const lockPath = join(dir, "package-lock.json");
    // Fixture: lockfile that only has dependency entries, no root "" entry.
    writeFileSync(lockPath, JSON.stringify({
        name: "fixture",
        lockfileVersion: 3,
        requires: true,
        packages: { "node_modules/example": { version: "1.0.0" } },
    }, null, 2) + "\n", "utf8");
    const lock = readJson(lockPath);
    assert.throws(() => assertRootPackageVersion(lock, "1.0.0"), (err) => {
        assert.ok(err instanceof assert.AssertionError,
            `expected an AssertionError, got ${err && err.constructor && err.constructor.name}`);
        assert.ok(err.message.includes(MISSING_ROOT_MSG),
            `message must explain the missing root entry: ${err.message}`);
        return true;
    });
});

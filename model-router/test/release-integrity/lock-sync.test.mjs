// Domain: lockfile sync — package-lock.json must never lag behind package.json.
// Issue #515: the release bot bumped only package.json, leaving the lock several
// releases behind (1.0.152 vs 1.0.155). Both version fields are checked: the
// root "version" and packages[""].version.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./helpers.mjs";

const LOCK = join(REPO_ROOT, "package-lock.json");
const LOCK_SKIP = existsSync(LOCK)
    ? false
    : "installed copy: package-lock.json is not present (repo-only test)";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const FIX = "run `npm install --package-lock-only` to resync, and keep the "
    + "release bump step (release.yml) rewriting both fields";

test("package-lock.json root version matches package.json (issue #515)", { skip: LOCK_SKIP }, () => {
    const pkg = readJson(join(REPO_ROOT, "package.json"));
    const lock = readJson(LOCK);
    assert.equal(lock.version, pkg.version,
        `package-lock.json root version ${lock.version} drifted from package.json ${pkg.version} — ${FIX}`);
});

test('package-lock.json packages[""].version matches package.json (issue #515)', { skip: LOCK_SKIP }, () => {
    const pkg = readJson(join(REPO_ROOT, "package.json"));
    const lock = readJson(LOCK);
    assert.equal(lock.packages[""].version, pkg.version,
        `package-lock.json packages[""].version ${lock.packages[""].version} drifted from package.json ${pkg.version} — ${FIX}`);
});

// Domain: tag anomaly detection (findOrphanTags, findWrongTreeTags) and
// tag name filters (isReleaseTagName, isScannableTagName).

import { test } from "node:test";
import assert from "node:assert/strict";

test("findOrphanTags reports a tag whose commit is unreachable from HEAD", async () => {
    const { findOrphanTags } = await import("../../../scripts/check-release-integrity.mjs");
    const reachable = new Set(["deadbeef00000000000000000000000000000000"]);
    assert.deepEqual(
        findOrphanTags({ "1.0.99": "cafebabedeadbeefcafebabe", "1.0.2": "deadbeef00000000000000000000000000000000" }, reachable),
        [{ kind: "orphan", version: "1.0.99", sha: "cafebabedeadbeefcafebabe" }],
    );
});

test("findWrongTreeTags reports a tag whose tree declares a different version", async () => {
    const { findWrongTreeTags } = await import("../../../scripts/check-release-integrity.mjs");
    const tv = {
        "deadbeef00000000000000000000000000000000": "1.0.2",
        "cafebabedeadbeefcafebabe": "1.0.3",
    };
    assert.deepEqual(
        findWrongTreeTags({ "1.0.99": "cafebabedeadbeefcafebabe", "1.0.2": "deadbeef00000000000000000000000000000000" }, tv),
        [{ kind: "wrong-tree", version: "1.0.99", sha: "cafebabedeadbeefcafebabe", treeVersion: "1.0.3" }],
    );
});

// ── isReleaseTagName: strict semver tag filter (issue #262) ───────────────────
// The gate used to accept any tag starting with "v", which let junk like "vfoo"
// or "v2-beta" pollute the tag-side anomaly detection and version lookups. The
// strict predicate keeps only vMAJOR.MINOR.PATCH.

test("isReleaseTagName accepts well-formed v1.0.x release tags", async () => {
    const { isReleaseTagName } = await import("../../../scripts/check-release-integrity.mjs");
    for (const name of ["v1.0.0", "v1.0.33", "v1.0.77", "v0.1.2", "v12.30.7"]) {
        assert.equal(isReleaseTagName(name), true, `expected ${name} to be a release tag`);
    }
});

test("isReleaseTagName rejects pre-release, junk and non-semver tags", async () => {
    const { isReleaseTagName } = await import("../../../scripts/check-release-integrity.mjs");
    for (const name of ["v2-beta", "vfoo", "v1.0", "v1.0.0-beta.1", "v1.0.0+build", "release-1", "1.0.0", "v", "v1.0.0.0", ""]) {
        assert.equal(isReleaseTagName(name), false, `expected ${JSON.stringify(name)} to be rejected`);
    }
});

test("isReleaseTagName ignores surrounding whitespace and nullish input", async () => {
    const { isReleaseTagName } = await import("../../../scripts/check-release-integrity.mjs");
    assert.equal(isReleaseTagName("  v1.0.5  "), true);
    assert.equal(isReleaseTagName(null), false);
    assert.equal(isReleaseTagName(undefined), false);
});

// ── isScannableTagName: broad tag-scan filter (issue #274) ────────────────────
// Orphan / wrong-tree monitoring must cover EVERY version-shaped tag, including
// pre-release and build suffixes that strict semver drops; version comparison
// still uses isReleaseTagName. Junk tags stay out.

test("isScannableTagName accepts pre-release and build tags strict semver rejects", async () => {
    const { isScannableTagName, isReleaseTagName } = await import("../../../scripts/check-release-integrity.mjs");
    for (const name of ["v1.0.99-rc1", "v1.0.0-beta.1", "v1.0.0+build", "v2.0.0-alpha+exp", "v1.0.0", "v12.30.7"]) {
        assert.equal(isScannableTagName(name), true, `expected ${name} to be scanned`);
    }
    // Sanity: these pre-release/build shapes are NOT release tags, so the broad
    // scan predicate is strictly wider than the strict one.
    assert.equal(isReleaseTagName("v1.0.99-rc1"), false);
    assert.equal(isReleaseTagName("v1.0.0+build"), false);
});

test("isScannableTagName rejects junk and non-v-prefixed tags", async () => {
    const { isScannableTagName } = await import("../../../scripts/check-release-integrity.mjs");
    for (const name of ["vfoo", "release-1", "1.0.0", "v", "v-beta", "", "ver1.0.0"]) {
        assert.equal(isScannableTagName(name), false, `expected ${JSON.stringify(name)} to be rejected`);
    }
});

test("isScannableTagName trims whitespace and tolerates nullish input", async () => {
    const { isScannableTagName } = await import("../../../scripts/check-release-integrity.mjs");
    assert.equal(isScannableTagName("  v1.0.99-rc1  "), true);
    assert.equal(isScannableTagName(null), false);
    assert.equal(isScannableTagName(undefined), false);
});

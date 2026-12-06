// Domain: purity tests — checkReleaseIntegrity must be the pure core of the gate.

import { test } from "node:test";
import assert from "node:assert/strict";
import { REPO_ONLY_SKIP } from "./helpers.mjs";

// ── issue #295 purity requirement (PR #301 review follow-up) ──────────────────
// checkReleaseIntegrity must be the pure core of the gate: it consumes the
// already-read data passed as parameters and performs no filesystem or git I/O.
// These fixtures use versions that cannot exist in the real repository, so any
// hidden default read (CHANGELOG, tags, rev-list) would change the result.

test("checkReleaseIntegrity is pure: synthetic inputs yield drift/orphan/wrong-tree without I/O", { skip: REPO_ONLY_SKIP }, async () => {
    const { checkReleaseIntegrity } = await import("../../../scripts/check-release-integrity.mjs");
    const A = "9999999999999999999999999999999999999901";
    const B = "9999999999999999999999999999999999999902";
    const res = checkReleaseIntegrity({
        changelogText: "## [9.9.1] - synthetic\n",
        records: [
            { sha: A, subject: "chore(release): v9.9.1 [skip ci]", body: "" },
            { sha: B, subject: "chore(release): v9.9.2 [skip ci]", body: "" },
        ],
        tagVersions: ["9.9.1", "9.9.3"],
        tagShas: { "9.9.1": A, "9.9.2": B, "9.9.3": "8888888888888888888888888888888888888888" },
        headShas: [A, B],
        treeVersions: { [A]: "9.9.1", [B]: "9.9.7" },
    });
    assert.equal(res.checked, 2, "release commits come from the records parameter");
    assert.deepEqual(
        res.findings,
        [
            { version: "9.9.2", missingTag: true, missingChangelog: true, sha: B },
            { kind: "orphan", version: "9.9.3", sha: "8888888888888888888888888888888888888888" },
            { kind: "wrong-tree", version: "9.9.2", sha: B, treeVersion: "9.9.7" },
        ],
        "drift, orphan and wrong-tree all derive from the parameters alone",
    );
});

test("checkReleaseIntegrity applies rollback, known-drift and extraAllow exemptions purely", { skip: REPO_ONLY_SKIP }, async () => {
    const { checkReleaseIntegrity } = await import("../../../scripts/check-release-integrity.mjs");
    const A = "7777777777777777777777777777777777777701";
    const R = "7777777777777777777777777777777777777702";
    const res = checkReleaseIntegrity({
        changelogText: "",
        records: [
            { sha: R, subject: 'Revert "chore(release): v9.8.1 [skip ci]"', body: "This reverts commit " + A + ".\n" },
            { sha: A, subject: "chore(release): v9.8.1 [skip ci]", body: "" },
            { sha: "7777777777777777777777777777777777777703", subject: "chore(release): v9.8.2 [skip ci]", body: "" },
            { sha: "7777777777777777777777777777777777777704", subject: "chore(release): v9.8.9 [skip ci]", body: "" },
        ],
        tagVersions: [],
        tagShas: {},
        headShas: [R, A],
        extraAllow: ["9.8.9"],
        knownDrift: { "9.8.2": { reason: "synthetic documented drift", bumpShas: ["7777777777777777777777777777777777777703"] } },
    });
    // 9.8.1 exempt via the synthetic rollback record, 9.8.2 via the injected
    // knownDrift table, 9.8.9 via extraAllow: the gate sees no drift at all,
    // and the built-in KNOWN_DRIFT (1.0.33) is untouched.
    assert.deepEqual(res.findings, []);
    assert.deepEqual(res.rollbackExemptions, [{ version: "9.8.1", bumpSha: A }]);
    assert.ok(res.exempted.includes("9.8.1") && res.exempted.includes("9.8.2") && res.exempted.includes("9.8.9"));
    assert.ok(!res.exempted.includes("1.0.33"), "knownDrift parameter overrides the built-in table");
});

test("checkReleaseIntegrity with no arguments reads nothing (no default I/O)", { skip: REPO_ONLY_SKIP }, async () => {
    const { checkReleaseIntegrity } = await import("../../../scripts/check-release-integrity.mjs");
    // A pure core must tolerate empty input: no CHANGELOG read, no git call.
    const res = checkReleaseIntegrity();
    assert.deepEqual(res.findings.filter((f) => !f.kind), [], "no release commits means no drift findings");
    assert.equal(res.checked, 0);
});

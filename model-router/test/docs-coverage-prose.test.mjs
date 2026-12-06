// Guard #441: the Node 26 coverage leg was promoted from informational
// (coverage-node-info, continue-on-error) to the blocking coverage-node-gate
// job in #429, so docs/testing-ci.md must never describe it again as unable
// to fail the build ("CI stays green by design" and friends). The policy
// marker and job-state sync are checked by coverage-policy.test.mjs; this
// test bans the stale prose in both languages.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const FORBIDDEN = [
    "never fail the build",
    "CI stays green by design",
    "nunca puede fallar el build",
    "CI se mantiene verde por dise\u00f1o",
];

test("docs/testing-ci.md never calls the Node 26 coverage leg non-blocking", async () => {
    const doc = await readFile(join(repoRoot, "docs", "testing-ci.md"), "utf8");
    for (const phrase of FORBIDDEN) {
        assert.ok(
            !doc.toLowerCase().includes(phrase.toLowerCase()),
            `docs/testing-ci.md contains stale Node 26 coverage prose: "${phrase}" ` +
                "(the leg is the blocking coverage-node-gate job since #429)",
        );
    }
});

test("docs/testing-ci.md documents the Node 26 leg as blocking", async () => {
    const doc = await readFile(join(repoRoot, "docs", "testing-ci.md"), "utf8");
    assert.match(doc, /coverage-node-gate/, "Node 26 job name missing from docs/testing-ci.md");
    assert.match(doc, /\*\*blocking\*\*/, "docs/testing-ci.md must document the leg as blocking");
});

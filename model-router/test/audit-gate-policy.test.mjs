// Guard #542: the dependency audit supply-chain gate must stay in sync across
// three artifacts:
//   1. the `audit` script in package.json (npm audit --audit-level=high),
//   2. the audit step in the `lint` job of .github/workflows/test.yml,
//   3. the documented policy in docs/testing-ci.md section 9.
// The gate is blocking: no continue-on-error, no `|| true`, threshold high.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFile(join(repoRoot, rel), "utf8");

/** Extract the `lint` job block from test.yml (up to the next top-level job key or EOF). */
function extractJob(workflow, jobName) {
    const match = new RegExp(`^  ${jobName}:\\r?\\n((?:(?!^  \\S)[\\s\\S])*)`, "m").exec(workflow);
    return match ? match[1] : null;
}

/**
 * Extract the audit step block from a job (#558 narrowing).
 * Splits the job into step chunks (each starting at the `      - ` step
 * indent) and returns the chunk whose `run` invokes `npm run audit`, so the
 * blocking-gate guards below apply to the audit step only — not the whole
 * job — letting other steps use `continue-on-error` legitimately.
 */
function extractAuditStep(job) {
    return job.split(/^ {6}- /m).slice(1).find((step) => /npm run audit/.test(step)) ?? null;
}

test("package.json declares the audit script with the high threshold", async () => {
    const pkg = JSON.parse(await read("package.json"));
    assert.equal(
        pkg.scripts.audit,
        "npm audit --audit-level=high",
        "package.json audit script drifted from the documented threshold (high)"
    );
});

test("test.yml lint job runs the blocking audit gate", async () => {
    const workflow = await read(".github/workflows/test.yml");
    const lintJob = extractJob(workflow, "lint");
    assert.ok(lintJob, "lint job not found in .github/workflows/test.yml");
    assert.match(
        lintJob,
        /npm run audit/,
        "lint job does not run the audit gate (npm run audit, #542)"
    );
    // #558 narrowing: the blocking-gate guards apply only to the audit step,
    // not the whole lint job (other steps may use continue-on-error legitimately).
    const auditStep = extractAuditStep(lintJob);
    assert.ok(auditStep, "audit step not found in the lint job");
    assert.doesNotMatch(
        auditStep,
        /continue-on-error/,
        "audit gate must be blocking: no continue-on-error on the audit step"
    );
    assert.doesNotMatch(
        auditStep,
        /npm audit[^\n]*\|\|/,
        "audit step must not swallow the exit code with `||`"
    );
});

test("#558: continue-on-error guard is scoped to the audit step, not the job", () => {
    // Synthetic lint job: a sibling step legitimately opts out of blocking,
    // while the audit step itself must never gain continue-on-error.
    const syntheticJob = [
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Install devDependencies",
        "        run: npm ci",
        "      - name: npm audit supply-chain gate (#542)",
        "        run: npm run audit",
        "      - name: ESLint rule regression test (#522)",
        "        continue-on-error: true",
        "        run: node --test model-router/test/renderer-no-innerhtml.test.mjs"
    ].join("\n");
    const auditStep = extractAuditStep(syntheticJob);
    assert.ok(auditStep, "audit step not extracted from synthetic job");
    // Legitimate change: a sibling step's continue-on-error must not trip the guard.
    assert.doesNotMatch(auditStep, /continue-on-error/);
    // Malicious change: adding continue-on-error to the audit step itself must trip it.
    const tamperedStep = `${auditStep}        continue-on-error: true\n`;
    assert.throws(
        () => assert.doesNotMatch(tamperedStep, /continue-on-error/),
        "continue-on-error on the audit step must be rejected"
    );
});

test("docs/testing-ci.md section 9 documents the audit policy", async () => {
    const doc = await read("docs/testing-ci.md");
    assert.match(
        doc,
        /## 9\. Dependency audit policy/,
        "section 9 (dependency audit policy) missing from docs/testing-ci.md"
    );
    assert.match(
        doc,
        /Policy marker \(#542\)[\s\S]*blocking[\s\S]*threshold is[\s\S]*?\*\*high\*\*/,
        "policy marker must document the gate as blocking with a high threshold"
    );
    assert.match(
        doc,
        /npm audit --audit-level=high/,
        "documented audit command drifted from the gate script"
    );
});

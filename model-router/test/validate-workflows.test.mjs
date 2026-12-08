// Issue #660: strict YAML validation gate for .github/workflows. The gate
// script (scripts/validate-workflows.mjs) parses every workflow with js-yaml
// in strict mode (uniqueKeys) and must fail on duplicate keys or invalid
// syntax — the regression class of #647/#656. These tests pin both halves:
// the real workflows parse cleanly, and the duplicate-key / invalid-syntax
// fixtures make the CLI exit non-zero with a readable finding.
//
// js-yaml is a devDependency; the CI test matrix runs without `npm ci`, so
// the file skips itself there instead of crashing the matrix with
// ERR_MODULE_NOT_FOUND (same convention as renderer-no-innerhtml.test.mjs).
// The dedicated workflow-yaml-gate job in test.yml runs `npm ci` first and
// exercises this file for real.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scriptPath = join(repoRoot, "scripts", "validate-workflows.mjs");
const workflowsDir = join(repoRoot, ".github", "workflows");
const duplicateKeyFixture = join(repoRoot, "model-router", "test", "fixtures", "workflow-duplicate-key.yml");
const invalidSyntaxFixture = join(repoRoot, "model-router", "test", "fixtures", "workflow-invalid-syntax.yml");

const yamlModule = await import("js-yaml").catch(() => undefined);
const skipReason = yamlModule
    ? false
    : "js-yaml not installed (CI test job runs without npm ci); workflow-yaml-gate job exercises this file";

/** Run the gate script as a child process; returns the spawn result. */
function runGate(...args) {
    return spawnSync(process.execPath, [scriptPath, ...args], {
        encoding: "utf8",
        timeout: 60_000,
    });
}

test("validate-workflows: every real workflow parses in strict mode (#660)", { skip: skipReason }, async () => {
    const { validatePath, collectWorkflowFiles } = await import(pathToFileURL(scriptPath).href);
    const files = collectWorkflowFiles(workflowsDir);
    assert.ok(files.length > 0, "expected at least one workflow file in .github/workflows/");
    const findings = validatePath(workflowsDir);
    assert.deepEqual(
        findings,
        [],
        `strict-mode violations in real workflows:\n${findings.map((f) => `${f.file}:${f.line}: ${f.message}`).join("\n")}`,
    );
});

test("validate-workflows: CLI exits 0 on the real .github/workflows (#660)", { skip: skipReason }, () => {
    const result = runGate(workflowsDir);
    assert.equal(result.status, 0, `expected exit 0, got ${result.status}\n${result.stderr}`);
    assert.match(result.stdout, /ok:/);
});

test("validate-workflows: duplicate key fixture makes the CLI fail (#660)", { skip: skipReason }, () => {
    const result = runGate(duplicateKeyFixture);
    assert.notEqual(result.status, 0, "expected the gate to reject a duplicate-key YAML");
    const output = `${result.stdout}\n${result.stderr}`;
    assert.match(output, /duplicat/i, `expected a duplicate-key finding in:\n${output}`);
    assert.ok(output.includes("workflow-duplicate-key.yml"), `expected the fixture to be named in:\n${output}`);
});

test("validate-workflows: invalid syntax fixture makes the CLI fail (#660)", { skip: skipReason }, () => {
    const result = runGate(invalidSyntaxFixture);
    assert.notEqual(result.status, 0, "expected the gate to reject invalid YAML syntax");
    const output = `${result.stdout}\n${result.stderr}`;
    assert.ok(output.includes("workflow-invalid-syntax.yml"), `expected the fixture to be named in:\n${output}`);
});

test("validate-workflows: missing target is a usage error, exit 2 (#660)", { skip: skipReason }, () => {
    const result = runGate(join(repoRoot, ".github", "does-not-exist"));
    assert.equal(result.status, 2, `expected exit 2 for a missing target, got ${result.status}`);
});

// Strict YAML validation gate for .github/workflows (issue #660).
// Parses every workflow with js-yaml in strict mode (uniqueKeys: true) and
// fails on duplicate mapping keys or invalid syntax — the regression class of
// #647/#656, where a broken workflow YAML merged silently and the gate only
// surfaced on the next scheduled run. js-yaml is a devDependency, so the gate
// runs in CI after `npm ci` (see the workflow-yaml-gate job in
// .github/workflows/test.yml) and locally with the dev toolchain installed.
//
// Usage: node scripts/validate-workflows.mjs [path...]
//   path  file or directory to validate (default: .github/workflows)
//
// Exit codes (#275 convention): 0 clean, 1 validation findings, 2 usage error.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadAll, YAMLException } from "js-yaml";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_TARGET = join(REPO_ROOT, ".github", "workflows");
const WORKFLOW_EXT_RE = /\.(?:yml|yaml)$/i;

// Strict parsing: duplicate keys throw instead of silently overwriting
// (js-yaml >= 4 semantics), which is exactly the class of edit that #647/#656
// shipped — a second `name:`/`jobs:` key clobbering the first.
export const STRICT_OPTIONS = Object.freeze({ uniqueKeys: true });

/**
 * Collect the workflow files under `dir` (sorted, *.yml/*.yaml only).
 * Returns [] when the directory does not exist.
 */
export function collectWorkflowFiles(dir) {
    let names;
    try {
        names = readdirSync(dir);
    } catch {
        return [];
    }
    return names
        .filter((name) => WORKFLOW_EXT_RE.test(name))
        .sort()
        .map((name) => join(dir, name));
}

/**
 * Parse one YAML source strictly. Returns an array of findings
 * ([{ file, line, message }]); empty when the source parses cleanly.
 * Multi-document sources are parsed document by document (workflows are
 * single-document, but loadAll keeps the gate honest if that ever changes).
 */
export function validateSource(text, file) {
    const findings = [];
    try {
        // loadAll rejects empty documents and propagates YAMLException for
        // duplicate keys / syntax errors with a 0-based mark.
        loadAll(text, STRICT_OPTIONS);
    } catch (err) {
        if (!(err instanceof YAMLException)) throw err;
        findings.push({
            file,
            line: err.mark ? err.mark.line + 1 : null,
            message: err.reason ?? err.message,
        });
    }
    return findings;
}

/**
 * Validate one path: a single file or a directory of workflow files.
 * Returns [{ file, line, message }]; empty when everything parses cleanly.
 * Throws when the path does not exist (usage error, exit 2).
 */
export function validatePath(target) {
    const stats = statSync(target); // throws ENOENT for a bad path
    if (stats.isFile()) {
        return validateSource(readFileSync(target, "utf8"), target);
    }
    if (!stats.isDirectory()) {
        throw new Error(`not a file or directory: ${target}`);
    }
    const files = collectWorkflowFiles(target);
    if (files.length === 0) {
        throw new Error(`no .yml/.yaml workflow files found in ${target}`);
    }
    return files.flatMap((file) => validateSource(readFileSync(file, "utf8"), file));
}

function printFindings(findings) {
    for (const { file, line, message } of findings) {
        const where = line === null ? file : `${file}:${line}`;
        console.error(`FAIL ${where}: ${message}`);
    }
}

function main(argv) {
    const targets = argv.length > 0 ? argv : [DEFAULT_TARGET];
    let findings = [];
    try {
        for (const target of targets) {
            findings.push(...validatePath(resolve(target)));
        }
    } catch (err) {
        console.error(`ERROR: ${err.message}`);
        return 2;
    }
    if (findings.length > 0) {
        printFindings(findings);
        console.error(
            `\n${findings.length} workflow YAML finding(s). Fix the strict-mode ` +
                "violations (duplicate keys / invalid syntax) before merging.",
        );
        return 1;
    }
    console.log(`ok: ${targets.length} target(s) parsed in strict mode (uniqueKeys)`);
    return 0;
}

const isCli = process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isCli) {
    process.exitCode = main(process.argv.slice(2));
}

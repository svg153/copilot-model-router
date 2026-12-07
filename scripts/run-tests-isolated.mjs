// Isolated test runner (issue #519): runs every test file in its own Node
// process so cross-test pollution (shared globals, ENV mutation, execution
// order) is caught instead of hidden by a single shared-process suite run.
//
// Test discovery mirrors `npm test` (scripts/run-tests.mjs passes the whole
// `model-router/test/` directory to `node --test`, which recursively runs
// every `*.test.mjs` file). This script walks the same directory and spawns
// `node --test <file>` per file with NODE_ENV=test, sequentially.
//
// Usage: node scripts/run-tests-isolated.mjs [--fail-fast] [file-or-dir...]
// Defaults to model-router/test/ when no paths are given.

import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.env.NODE_ENV = "test";

const TEST_FILE_PATTERN = /\.test\.mjs$/;

async function discoverTestFiles(rootDir) {
    const found = [];
    const entries = await readdir(rootDir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = join(rootDir, entry.name);
        if (entry.isDirectory()) {
            found.push(...(await discoverTestFiles(fullPath)));
        } else if (TEST_FILE_PATTERN.test(entry.name)) {
            found.push(fullPath);
        }
    }
    return found.sort();
}

function runIsolated(file) {
    return new Promise((resolveRun) => {
        const child = spawn(process.execPath, ["--test", file], {
            cwd: repoRoot,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.on("data", (chunk) => { output += chunk; });
        child.stderr.on("data", (chunk) => { output += chunk; });
        child.on("error", (err) => {
            resolveRun({ file, code: 1, output: `Failed to start process: ${err.message}` });
        });
        child.on("exit", (code) => {
            resolveRun({ file, code: code ?? 1, output });
        });
    });
}

function parseArgs(argv) {
    const failFast = argv.includes("--fail-fast");
    const paths = argv.filter((a) => !a.startsWith("--"));
    return { failFast, paths };
}

const { failFast, paths } = parseArgs(process.argv.slice(2));

// Build the target list: explicit CLI paths, or the default suite directory.
const roots = paths.length > 0
    ? paths.map((p) => resolve(repoRoot, p))
    : [resolve(repoRoot, "model-router", "test")];

const files = [];
for (const root of roots) {
    const rootStat = await stat(root);
    if (rootStat.isDirectory()) {
        files.push(...(await discoverTestFiles(root)));
    } else {
        files.push(root);
    }
}

if (files.length === 0) {
    console.error("No test files found.");
    process.exit(1);
}

console.log(`Running ${files.length} test file(s) in isolated processes (one per file)...`);

const results = [];
const failures = [];
for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const label = relative(repoRoot, file).replaceAll("\\", "/");
    process.stdout.write(`[${i + 1}/${files.length}] ${label} ... `);
    const result = await runIsolated(file);
    if (result.code === 0) {
        console.log("pass");
    } else {
        console.log("FAIL");
        failures.push({ label, output: result.output });
    }
    results.push({ label, code: result.code });
    if (result.code !== 0 && failFast) {
        // Stop at the first failure when explicitly asked; by default every
        // file is surveyed so the summary shows the full pollution picture.
        break;
    }
}

const passed = results.filter((r) => r.code === 0).length;
const failed = results.filter((r) => r.code !== 0).length;

console.log("");
console.log("Isolated test summary:");
console.log(`  files run: ${results.length}/${files.length}`);
console.log(`  passed:    ${passed}`);
console.log(`  failed:    ${failed}`);

if (failures.length > 0) {
    console.log("");
    console.log("Failing files:");
    for (const failure of failures) {
        console.log(`--- ${failure.label} ---`);
        // Print the tail of the output: the TAP summary and the assertion
        // failures are what matter for diagnosis.
        const tail = failure.output.split("\n").slice(-40).join("\n");
        console.log(tail);
        console.log(`--- end ${failure.label} ---`);
    }
    process.exit(1);
}

console.log("All test files passed in isolation.");

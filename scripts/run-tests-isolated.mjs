// Isolated test runner (issue #519): runs every test file in its own Node
// process so cross-test pollution (shared globals, ENV mutation, execution
// order) is caught instead of hidden by a single shared-process suite run.
//
// Test discovery mirrors `npm test` (scripts/run-tests.mjs passes the whole
// `model-router/test/` directory to `node --test`, which recursively runs
// every `*.test.mjs` file). This script walks the same directory and spawns
// `node --test <file>` per file with NODE_ENV=test, in a bounded pool of
// concurrent workers (issue #735).
//
// Usage: node scripts/run-tests-isolated.mjs [--fail-fast] [--concurrency N] [file-or-dir...]
// Concurrency defaults to os.availableParallelism() (capped at the file
// count); `--concurrency 1` restores the old sequential behavior.
// Defaults to model-router/test/ when no paths are given.

import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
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
    const paths = [];
    let concurrency = null;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === "--concurrency") {
            concurrency = Number(argv[++i]);
        } else if (arg.startsWith("--concurrency=")) {
            concurrency = Number(arg.slice("--concurrency=".length));
        } else if (arg.startsWith("--")) {
            continue;
        } else {
            paths.push(arg);
        }
    }
    return { failFast, concurrency, paths };
}

const { failFast, concurrency: concurrencyArg, paths } = parseArgs(process.argv.slice(2));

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

// Validate --concurrency before running anything.
let concurrency = concurrencyArg;
if (concurrency !== null && (!Number.isInteger(concurrency) || concurrency < 1)) {
    console.error(`Invalid --concurrency value: ${concurrencyArg}. Expected a positive integer.`);
    process.exit(1);
}
if (concurrency === null || concurrency > files.length) {
    // Default: use every available core, capped at the number of files.
    concurrency = Math.max(1, Math.min(availableParallelism(), files.length));
}

console.log(`Running ${files.length} test file(s) in isolated processes (one per file), concurrency ${concurrency}...`);

// Bounded worker pool: each worker pulls the next file index until the queue
// is empty. `--fail-fast` stops scheduling *new* files after a failure;
// workers already spawned still finish (same spawn command per file, process
// isolation unchanged). Aggregated output is re-sorted by file order so the
// summary and failing-files section are deterministic regardless of
// completion order.
async function runPool(fileList) {
    const results = [];
    let nextIndex = 0;
    let stopScheduling = false;

    async function worker() {
        while (!stopScheduling) {
            const index = nextIndex++;
            if (index >= fileList.length) return;
            const label = relative(repoRoot, fileList[index]).replaceAll("\\", "/");
            const result = await runIsolated(fileList[index]);
            process.stdout.write(`[${index + 1}/${fileList.length}] ${label} ... ${result.code === 0 ? "pass" : "FAIL"}\n`);
            results.push({ index, label, code: result.code, output: result.output });
            if (result.code !== 0 && failFast) {
                stopScheduling = true;
            }
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(concurrency, fileList.length) }, () => worker()),
    );
    results.sort((a, b) => a.index - b.index);
    return results;
}

const results = await runPool(files);
const failures = results.filter((r) => r.code !== 0);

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

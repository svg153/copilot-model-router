// Issue #789: the renderer-flows bench script must run headless (vm over the
// toy DOM, no browser, no server) and exit 0 on a clean run. The bench itself
// is excluded from `npm test` (scripts/ is not in the test glob); this test
// only proves the CLI contract: tiny iteration count, exit codes per the #275
// convention (0 clean, 1 hard breach, 2 usage error). The budget arithmetic
// is exercised manually via doctored baselines, not here — a committed
// baseline measured on the author's machine must not become a flaky gate in
// the test matrix (the CI bench job carries continue-on-error for that).

import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BENCH = fileURLToPath(new URL("../../scripts/bench-renderer.mjs", import.meta.url));
const FLOWS = ["renderCatalog", "renderRouters", "computeImportProfileDiff"];

function runBench(args) {
    return spawnSync(process.execPath, [BENCH, ...args], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 120_000,
    });
}

test("bench:renderer runs headless and exits 0 with a tiny iteration count", () => {
    const r = runBench(["--iters", "1", "--no-gate"]);
    assert.equal(r.status, 0, `bench failed: ${r.stderr || r.error}`);
    for (const flow of FLOWS) {
        assert.ok(r.stdout.includes(flow), `stdout must report the ${flow} flow`);
    }
    assert.match(r.stdout, /median \d+\.\d+ ms/, "each flow must print a measured median");
});

test("a missing baseline is a usage error (exit 2), not a crash", () => {
    const r = runBench(["--iters", "1", "--baseline", "definitely-missing-baseline.json"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no baseline/i);
});

test("an invalid --iters value is a usage error (exit 2)", () => {
    const r = runBench(["--iters", "abc"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--iters/);
});

test("an unknown --flow name is a usage error (exit 2)", () => {
    const r = runBench(["--flow", "nope", "--no-gate", "--iters", "1"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown --flow/i);
});

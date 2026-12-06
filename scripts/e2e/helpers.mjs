// Shared fixtures + HTTP harness for the e2e suite (issue #430 split).
//
// Everything here is behavior-preserving code lifted verbatim from the former
// single-file scripts/e2e.mjs: the stub catalog, the demo router fixture, the
// token mask, and the check/report harness the domain modules share. The
// orchestrator (scripts/e2e.mjs) owns boot + teardown and passes a `ctx`
// object into each domain module's run().

import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

// Issue #143: one source for the resilient teardown and the leak regex, shared
// with the unit suites. Loaded before the boot so the failure path can clean up.
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
export const { closeServer, removeTempDir, assertNoPathLeak: assertNoLeakedPaths } = await import(
    pathToFileURL(join(repoRoot, "model-router", "test", "suite-helpers.mjs")).href
);

export const STUB_CATALOG = {
    providers: [
        {
            id: "custom",
            label: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                { id: "custom/strong", label: "Strong", vendor: "custom", tier: "high" },
            ],
        },
        // Issue #264: a second provider so the catalog can be filtered by it (the
        // renderer's provider filter is what the flow 10 invariant test pins).
        {
            id: "other",
            label: "other",
            name: "other",
            models: [
                { id: "other/big", label: "Big", vendor: "other", tier: "high" },
            ],
        },
    ],
    source: "live",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

// Names are chosen so ROLE_ROUTE_HINTS maps them onto workflow roles during
// /routers/apply (flow 3): "design..." -> plan, "quick edit" -> execute.
export const ROUTER = {
    version: 1,
    name: "e2e-demo",
    switching: "manual",
    routes: [
        { name: "deep-design", models: ["custom/plan"], effort: "high" },
        { name: "quick-edit", models: ["custom/flash"] },
    ],
};

export function mask(secret) {
    return `${secret.slice(0, 4)}…${secret.slice(-2)}`;
}

// Builds the shared harness. base/token are bound once the server is up via
// attachServer(); failures/passed live here so the boot error sink
// (orchestrator) and every domain module append to the same list.
export function createHarness({ home, repoRoot }) {
    const failures = [];
    let passed = 0;
    let base = null;
    let token = null;

    function attachServer(entry) {
        base = entry.url;
        token = entry.token;
    }

    async function get(path) {
        const res = await fetch(`${base}${path}`);
        const text = await res.text();
        return { res, text, json: text.startsWith("{") ? JSON.parse(text) : null };
    }

    async function post(path, body, opts = {}) {
        const headers = { "Content-Type": "application/json" };
        if (!opts.noToken) headers["X-Router-Token"] = token;
        const res = await fetch(`${base}${path}`, {
            method: "POST",
            headers,
            body: JSON.stringify(body ?? {}),
        });
        const text = await res.text();
        return { res, text, json: text ? JSON.parse(text) : null };
    }

    // Issue #143: the old guard was assert.doesNotMatch(text, /[A-Za-z]:[\\/]/). That
    // shape also matches any "word:" followed by a slash (the "p:/" of "https://", a
    // data: URI), so a body leaking nothing could fail it. The shared helper keeps the
    // drive letter standalone, and the absolute paths this run owns are checked by
    // string identity — the leak that actually matters here, and the only one
    // detectable on Linux, where no drive prefix exists.
    function assertNoPathLeak(text, label) {
        assertNoLeakedPaths(text, label, [home, repoRoot]);
    }

    function check(name, fn) {
        return (async () => {
            try {
                await fn();
                return true;
            } catch (error) {
                failures.push(`${name}: ${error?.message ?? error}`);
                console.error(`FAIL ${name}\n${error?.stack ?? error}`);
                return false;
            }
        })();
    }

    function report(name, ok) {
        if (ok) {
            passed += 1;
            console.log(`ok  ${name}`);
        }
        return ok;
    }

    return {
        failures,
        attachServer,
        get,
        post,
        check,
        report,
        assertNoPathLeak,
        passed: () => passed,
    };
}

// Issue #789: renderer-flows performance bench with soft/hard budgets.
//
// The renderer-flows suites (model-router/test/renderer-flows/*) and the
// #769/#747 perf tests verify correctness but carry no performance budget,
// so regressions in the hot render paths used to pass unnoticed. This script
// measures the three flows named in the issue with performance.now() on top
// of the REAL shipped client code: the same CLIENT_* template strings the
// canvas page mounts, executed in a `vm` over the toy DOM (same technique as
// the renderer-flows helpers and the catalog-search-perf test — headless, no
// browser, no server, zero dependencies).
//
// Flows (issue spec):
//   renderCatalog             — renderCatalog() over a large catalog
//                               (12 providers x 80 models = 960 models)
//   renderRouters             — renderRouters() over a bulk routers list
//                               (40 routers x 3 routes)
//   computeImportProfileDiff  — computeImportProfileDiff() over a 200-item
//                               bulk profile (half update, half add)
//
// Budgets (docs/testing-ci.md section 12):
//   SOFT  median > SOFT_FACTOR x baseline  -> prints a warning, exit 0
//   HARD  median > HARD_FACTOR x baseline  -> exit 1
// HARD_FACTOR defaults to 3 (the issue's "fail si >3x baseline"); the soft
// factor is a tighter early-warning band. The baseline lives in
// scripts/bench-renderer.baseline.json (committed); regenerate it with:
//   node scripts/bench-renderer.mjs --update-baseline
//
// Usage:
//   npm run bench:renderer
//   node scripts/bench-renderer.mjs [--iters N] [--soft-factor F] [--hard-factor F]
//       [--baseline PATH] [--update-baseline] [--no-gate] [--flow NAME]
//   BENCH_RENDERER_ITERS=N is honoured when --iters is absent.
//
// Exit codes (same convention as #275): 0 clean (soft warnings allowed),
// 1 hard budget breach, 2 usage error (missing baseline, bad option value).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { performance } from "node:perf_hooks";

import { CLIENT_CORE, CLIENT_CATALOG } from "../model-router/renderer/catalog-view.mjs";
import { CLIENT_ROUTERS } from "../model-router/renderer/routing-view.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_BASELINE = resolve(REPO_ROOT, "scripts", "bench-renderer.baseline.json");

// Dataset sizes from the issue spec: "renderCatalog con catálogo grande" and
// "computeImportProfileDiff con 200 items". The routers list gets a bulk set
// big enough to exercise the per-router editor blocks and the bulk bar.
const CATALOG_PROVIDERS = 12;
const CATALOG_MODELS_PER_PROVIDER = 80; // 960 models total
const BENCH_ROUTERS = 40;
const IMPORT_DIFF_CURRENT = 100; // routers already on disk
const IMPORT_DIFF_INCOMING = 200; // half collide -> update, half -> add

const DEFAULT_ITERS = 5;
const DEFAULT_SOFT_FACTOR = 1.5;
const DEFAULT_HARD_FACTOR = 3;

// --- synthetic datasets -----------------------------------------------------

function buildCatalogSnapshot() {
    const providers = [];
    for (let p = 0; p < CATALOG_PROVIDERS; p += 1) {
        const models = [];
        for (let m = 0; m < CATALOG_MODELS_PER_PROVIDER; m += 1) {
            models.push({
                id: `bench/provider-${p}/model-${m}`,
                label: `Bench model ${p}-${m}`,
                vendor: `vendor-${(m % 5) + 1}`,
                tier: ["cheap", "mid", "premium"][m % 3],
                context: 128000 + (m % 4) * 64000,
                bench: { total: 40 + ((m * 7 + p) % 55) },
                external: m % 2 === 0,
                vendorSource: "snapshot",
            });
        }
        providers.push({ name: `provider-${p}`, label: `Provider ${p}`, id: `provider-${p}`, models });
    }
    return { providers, source: "fallback", fetchedAt: "2026-12-08T00:00:00.000Z" };
}

function buildRouter(index, routeCount = 3) {
    const routes = [];
    for (let r = 0; r < routeCount; r += 1) {
        routes.push({
            name: `route-${r}`,
            models: [`bench/provider-${index % CATALOG_PROVIDERS}/model-${r}`, "custom/flash"],
            effort: ["low", "medium", "high"][r % 3],
            when: `ruta ${r} del router ${index}`,
        });
    }
    return {
        version: 1,
        name: `bench-router-${index}`,
        displayName: `Bench router ${index}`,
        switching: index % 2 === 0 ? "auto" : "manual",
        priority: index + 1,
        routes,
    };
}

// --- toy DOM (same shape as the renderer-flows helpers' makeNode) -----------

const noop = function () {};

function makeNode(tag) {
    const classes = new Set();
    return {
        tag,
        children: [],
        style: {},
        dataset: {},
        attrs: {},
        parentNode: null,
        classList: {
            add(...names) { names.forEach((n) => classes.add(n)); },
            remove(...names) { names.forEach((n) => classes.delete(n)); },
            contains(name) { return classes.has(name); },
            toggle(name) { if (classes.has(name)) { classes.delete(name); return false; } classes.add(name); return true; },
            get value() { return [...classes].join(" "); },
        },
        append() {
            for (const item of Array.prototype.flat.call(arguments)) {
                if (item) {
                    item.parentNode = this;
                    this.children.push(item);
                }
            }
        },
        replaceChildren() { for (const c of this.children) c.parentNode = null; this.children = []; },
        removeChild(child) { this.children = this.children.filter((c) => c !== child); if (child && child.parentNode === this) child.parentNode = null; },
        setAttribute(name, value) { this.attrs[name] = String(value); },
        getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
        addEventListener() {},
        removeEventListener() {},
        focus() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        closest() { return null; },
    };
}

function elShim(tag, props) {
    const node = makeNode(tag);
    if (props) Object.assign(node, props);
    return node;
}

// --- mounts ------------------------------------------------------------------

/**
 * Mount the catalog tab (CLIENT_CORE + CLIENT_CATALOG, the same concatenation
 * the page uses for those two sections) over the toy DOM with a large BOOT
 * catalog. Mirrors mountCoreClient() in the renderer-flows helpers, minus the
 * server: no fetch is ever issued by the measured flow.
 */
function mountCatalogClient() {
    const nodes = new Map();
    const sandbox = {
        console,
        BOOT: {
            routing: { version: 1, roles: {}, subagents: { agents: {} } },
            catalog: buildCatalogSnapshot(),
            catalogDiagnostics: {},
            benchmarks: { rows: [], meta: null, source: "none" },
            effortLevels: ["low", "medium", "high"],
            subagentTypes: ["explore", "task"],
            modelPolicies: ["required", "preferred"],
            routerToken: "",
            routingRevision: "absent",
            routers: [],
            routersRevision: "absent",
            routersUndos: 0,
        },
        UI_LANG: "es",
        document: {
            getElementById: (id) => {
                if (!nodes.has(id)) nodes.set(id, makeNode("div"));
                return nodes.get(id);
            },
            createElement: (tag) => makeNode(tag),
            createElementNS: (_ns, tag) => makeNode(tag),
            createTextNode: (text) => ({ tag: "#text", textContent: String(text), children: [] }),
            documentElement: { setAttribute: noop, getAttribute: () => null },
            body: makeNode("body"),
            addEventListener: noop,
            removeEventListener: noop,
            querySelector: () => null,
            querySelectorAll: () => [],
            activeElement: null,
        },
        localStorage: { getItem: () => null, setItem: noop },
        navigator: { language: "es" },
        window: { addEventListener: noop },
    };
    createContext(sandbox);
    runInContext(CLIENT_CORE + "\n" + CLIENT_CATALOG, sandbox);
    return sandbox;
}

/**
 * Mount the routers tab (CLIENT_ROUTERS) over stubbed DOM/fetch, mirroring
 * mountRoutersClient() in the renderer-flows helpers — but headless: fetch
 * returns a plausible empty refresh response instead of hitting a server.
 */
function mountRoutersClient(routers) {
    // clear(id) must hand back a real host node: renderRouters() bails out
    // early on a null host, which would bench nothing (unlike the test
    // harnesses, the bench measures the full render, not the state machine).
    const hosts = new Map();
    const clearHost = (id) => {
        if (!hosts.has(id)) hosts.set(id, makeNode("div"));
        const host = hosts.get(id);
        host.replaceChildren();
        return host;
    };
    const sandbox = {
        console,
        document: { getElementById: () => null },
        fetch: async () => ({ ok: true, json: async () => ({ routers: [], revision: "rev-2", undos: 1 }) }),
        clear: clearHost,
        el: elShim,
        renderAll: () => {},
        L: (es) => es,
        friendlyError: (error) => String(error?.message ?? error),
        errorCodeDetail: (code) => String(code || ""),
        UI_LANG: "es",
        effortLevels: ["low", "medium", "high"],
        modelPolicies: ["required", "preferred"],
        state: { version: 1, roles: {}, subagents: { agents: {} } },
        savedRouting: { version: 1, roles: {}, subagents: { agents: {} } },
        dirty: false,
        routers: JSON.parse(JSON.stringify(routers)),
        routersRevision: "rev-1",
        routersUndos: 0,
        routingRevision: "rev-1",
        modalChrome: () => ({ modal: makeNode("div"), detach() {} }),
        post: async () => ({}),
    };
    createContext(sandbox);
    runInContext(CLIENT_ROUTERS, sandbox);
    return sandbox;
}

// --- flows --------------------------------------------------------------------

const FLOWS = [
    {
        name: "renderCatalog",
        description: "renderCatalog() over a 960-model catalog (12 providers x 80)",
        setup() {
            const sandbox = mountCatalogClient();
            return () => sandbox.renderCatalog();
        },
    },
    {
        name: "renderRouters",
        description: `renderRouters() over ${BENCH_ROUTERS} routers x 3 routes`,
        setup() {
            const routers = Array.from({ length: BENCH_ROUTERS }, (_, i) => buildRouter(i));
            const sandbox = mountRoutersClient(routers);
            return () => sandbox.renderRouters();
        },
    },
    {
        name: "computeImportProfileDiff",
        description: `computeImportProfileDiff() over a ${IMPORT_DIFF_INCOMING}-item bulk profile`,
        setup() {
            const current = Array.from({ length: IMPORT_DIFF_CURRENT }, (_, i) => buildRouter(i));
            const sandbox = mountRoutersClient(current);
            // Bulk profile: the first IMPORT_DIFF_CURRENT names collide with
            // disk (update, with a field change so the diff computes changes),
            // the rest are new (add).
            const incoming = current.map((router, i) => {
                const copy = JSON.parse(JSON.stringify(router));
                copy.displayName = `${router.displayName} v2`;
                copy.priority = router.priority + 100;
                return copy;
            });
            for (let i = 0; i < IMPORT_DIFF_INCOMING - IMPORT_DIFF_CURRENT; i += 1) {
                incoming.push(buildRouter(IMPORT_DIFF_CURRENT + i));
            }
            const profile = {
                format: "copilot-model-router-bulk-router-profile",
                version: 1,
                exportedAt: "2026-12-08T00:00:00.000Z",
                routers: incoming,
            };
            return () => sandbox.computeImportProfileDiff(profile, sandbox.routers);
        },
    },
];

// --- measurement ----------------------------------------------------------------

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function measureFlow(flow, iters) {
    const op = flow.setup();
    op(); // warm-up: JIT the client functions before timing
    const samples = [];
    for (let i = 0; i < iters; i += 1) {
        const t0 = performance.now();
        op();
        samples.push(performance.now() - t0);
    }
    return median(samples);
}

// --- CLI ------------------------------------------------------------------------

function readNumberOption(flag, fallback, { integer = false } = {}) {
    const i = process.argv.indexOf(flag);
    if (i < 0) return fallback;
    const raw = process.argv[i + 1];
    const value = integer ? Number.parseInt(raw, 10) : Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
        console.error(`bench-renderer: ${flag} expects a ${integer ? "positive integer" : "positive number"}, got "${raw}"`);
        process.exit(2);
    }
    return value;
}

function readFlowFilter() {
    const names = [];
    for (let i = 0; i < process.argv.length; i += 1) {
        if (process.argv[i] === "--flow" && process.argv[i + 1]) names.push(process.argv[i + 1]);
    }
    return names;
}

function main() {
    const iters = readNumberOption("--iters",
        Number.parseInt(process.env.BENCH_RENDERER_ITERS ?? "", 10) || DEFAULT_ITERS,
        { integer: true });
    const softFactor = readNumberOption("--soft-factor", DEFAULT_SOFT_FACTOR);
    const hardFactor = readNumberOption("--hard-factor", DEFAULT_HARD_FACTOR);
    if (hardFactor < softFactor) {
        console.error(`bench-renderer: --hard-factor (${hardFactor}) must be >= --soft-factor (${softFactor})`);
        process.exit(2);
    }
    const baselinePath = (() => {
        const i = process.argv.indexOf("--baseline");
        return i > 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : DEFAULT_BASELINE;
    })();
    const updateBaseline = process.argv.includes("--update-baseline");
    const noGate = process.argv.includes("--no-gate");
    const filter = readFlowFilter();

    const flows = filter.length
        ? FLOWS.filter((f) => filter.includes(f.name))
        : FLOWS;
    if (!flows.length) {
        console.error(`bench-renderer: unknown --flow name(s): ${filter.join(", ")} ` +
            `(available: ${FLOWS.map((f) => f.name).join(", ")})`);
        process.exit(2);
    }

    let baseline = null;
    if (!noGate && !updateBaseline) {
        if (!existsSync(baselinePath)) {
            console.error(`bench-renderer: no baseline at ${baselinePath} — create it with ` +
                "`node scripts/bench-renderer.mjs --update-baseline`, or pass --no-gate for a report-only run.`");
            process.exit(2);
        }
        try {
            baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
        } catch (error) {
            console.error(`bench-renderer: baseline ${baselinePath} is not valid JSON (${error.message})`);
            process.exit(2);
        }
    }

    console.log(`renderer bench (#789): ${flows.length} flow(s), ${iters} iteration(s) each`);
    if (!noGate) console.log(`budgets: soft ${softFactor}x (warn), hard ${hardFactor}x (fail)`);

    const results = [];
    let softBreaches = 0;
    let hardBreaches = 0;
    for (const flow of flows) {
        const medianMs = measureFlow(flow, iters);
        const line = { name: flow.name, medianMs };
        let verdict = "report";
        if (baseline && typeof baseline.flows?.[flow.name]?.medianMs === "number") {
            const ratio = medianMs / baseline.flows[flow.name].medianMs;
            line.baselineMs = baseline.flows[flow.name].medianMs;
            line.ratio = ratio;
            if (ratio > hardFactor) {
                verdict = "HARD BREACH";
                hardBreaches += 1;
            } else if (ratio > softFactor) {
                verdict = "soft warning";
                softBreaches += 1;
            } else {
                verdict = "ok";
            }
        } else if (baseline && !noGate) {
            console.error(`bench-renderer: baseline has no medianMs for flow "${flow.name}" — ` +
                "regenerate it with --update-baseline.");
            process.exit(2);
        }
        results.push({ ...line, verdict });
    }

    for (const r of results) {
        const base = r.baselineMs !== undefined
            ? `  baseline ${r.baselineMs.toFixed(2)} ms, ratio ${r.ratio.toFixed(2)}x`
            : "";
        console.log(`  ${r.name.padEnd(24)} median ${r.medianMs.toFixed(2)} ms${base}  [${r.verdict}]`);
    }

    if (updateBaseline) {
        const payload = {
            "//": "Renderer-flows perf baseline (issue #789). Regenerate after an intentional renderer change with: node scripts/bench-renderer.mjs --update-baseline",
            generatedAt: new Date().toISOString(),
            iters,
            node: process.version,
            flows: Object.fromEntries(results.map((r) => [r.name, { medianMs: r.medianMs }])),
        };
        writeFileSync(baselinePath, JSON.stringify(payload, null, 2) + "\n");
        console.log(`baseline written to ${baselinePath}`);
        return 0;
    }

    if (hardBreaches) {
        console.error(`bench-renderer: ${hardBreaches} flow(s) breached the HARD budget ` +
            `(>${hardFactor}x baseline) — failing. Thresholds and calibration: docs/testing-ci.md section 12.`);
        return 1;
    }
    if (softBreaches) {
        console.warn(`bench-renderer: ${softBreaches} flow(s) over the SOFT budget (>${softFactor}x baseline) — warning only.`);
    }
    return 0;
}

process.exitCode = main();

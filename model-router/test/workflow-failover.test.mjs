// Issue #852: the opt-in failover chain (#838) is wired into the REAL provider
// call sites of this extension — the delegation stages of the plan-then-execute
// and router-decide workflows. These tests pin the wiring contract:
//   - fallback-served responses report servedBy/fallbackUsed per stage in the
//     workflow result and say so in the log (never a silent switch);
//   - 4xx answers and ClientError NEVER trigger failover (exactly one call);
//   - with no configured fallbackOrder the gate stays CLOSED: a 5xx propagates
//     after one call and the observability fields stay null (issue #852 grill:
//     byte-identical behavior when failover is not configured);
//   - at most one retry: a failing pin plus a failing first alternate propagate
//     the last error without touching later alternates.
import assert from "node:assert/strict";
import * as module from "node:module";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-workflow-failover-"));
process.env.COPILOT_HOME = home;
await mkdir(join(home, "extensions", "model-router", "artifacts"), { recursive: true });

if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const { planThenExecute, routerDecide } = await import("../workflow.mjs");
const { ClientError } = await import("../routing.mjs");

after(async () => {
    await removeTempDir(home);
});

const ROUTING_FILE = join(home, "extensions", "model-router", "artifacts", "routing.json");

// Provider-qualified pins ("pin/primary") survive catalog healing untouched, so
// the fixture never depends on the live catalog.
const ROUTER_DOC = {
    name: "failover-lane",
    switching: "manual",
    routes: [{ name: "execute", models: ["pin/primary"], effort: "low" }],
    fallbackOrder: ["alt/first", "alt/second"],
};

function routingFixture({ activeRouter }) {
    return {
        version: 1,
        roles: {
            orchestrate: { model: "pin/primary", effort: "high" },
            plan: { model: "pin/primary", effort: "max" },
            execute: { model: "pin/primary", effort: "low" },
            verify: { model: "pin/primary", effort: "medium" },
        },
        subagents: { agents: {} },
        ...(activeRouter ? { activeRouter } : {}),
    };
}

async function writeRouting(doc) {
    await writeFile(ROUTING_FILE, JSON.stringify(doc, null, 2), "utf8");
}

async function cleanRouting() {
    await rm(ROUTING_FILE, { force: true });
}

function contextWith(args, responder) {
    const calls = [];
    const logs = [];
    return {
        calls,
        logs,
        ctx: {
            args,
            runId: "test-run",
            phase: () => {},
            log: (message) => logs.push(String(message)),
            agent: async (prompt, options) => {
                calls.push({ prompt, ...options });
                return responder(options);
            },
            pipeline: async (units, runUnit) =>
                Promise.all(units.map((unit, index) => runUnit([], unit, index))),
        },
    };
}

const ORCHESTRATION = { summary: "Split the work.", targets: ["unit-a"] };

function httpError(status) {
    return Object.assign(new Error(`provider answered ${status}`), { status });
}

// A healthy pipeline responder; tests throw from their own wrapper when needed.
function pipelineResponder() {
    return (options) => {
        if (options.label === "orchestrate") return ORCHESTRATION;
        if (options.label === "plan") return "plan";
        if (options.label.startsWith("exec:")) return "ok";
        if (options.label === "verify") return "verdict";
        throw new Error(`unexpected stage ${options.label}`);
    };
}

test("fallback-served delegation reports servedBy/fallbackUsed per stage and logs it", async () => {
    await writeRouting(routingFixture({ activeRouter: ROUTER_DOC }));
    try {
        const stages = contextWith({ task: "T" }, (options) => {
            if (options.label === "orchestrate" && options.model === "pin/primary") throw httpError(503);
            return pipelineResponder()(options);
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, true);
        assert.equal(result.failover.enabled, true);
        // The orchestrate stage was served by the first alternate; every other
        // stage stayed on the pin.
        assert.deepEqual(result.failover.stages.orchestrate, [
            { servedBy: "alt/first", fallbackUsed: true },
        ]);
        assert.deepEqual(result.failover.stages.plan, [{ servedBy: "pin/primary", fallbackUsed: false }]);
        assert.deepEqual(stages.calls.map(({ label, model }) => ({ label, model })), [
            { label: "orchestrate", model: "pin/primary" },
            { label: "orchestrate", model: "alt/first" },
            { label: "plan", model: "pin/primary" },
            { label: "exec:0", model: "pin/primary" },
            { label: "verify", model: "pin/primary" },
        ]);
        assert.ok(stages.logs.some((line) => line.includes("fell back") && line.includes("alt/first")));
    } finally {
        await cleanRouting();
    }
});

test("4xx and ClientError never trigger failover: exactly one call, error propagates", async () => {
    await writeRouting(routingFixture({ activeRouter: ROUTER_DOC }));
    try {
        for (const error of [httpError(400), httpError(404), new ClientError("bad pin", "bad-pin")]) {
            const stages = contextWith({ task: "T" }, () => {
                throw error;
            });
            await assert.rejects(() => planThenExecute.run(stages.ctx));
            assert.equal(stages.calls.length, 1, `${error.name ?? error.constructor.name} must not retry`);
            assert.equal(stages.calls[0].model, "pin/primary");
        }
    } finally {
        await cleanRouting();
    }
});

test("pin plus first alternate both failing propagates the last error without touching later alternates", async () => {
    await writeRouting(routingFixture({ activeRouter: ROUTER_DOC }));
    try {
        const stages = contextWith({ task: "T" }, (options) => {
            if (options.label === "orchestrate") {
                if (options.model === "pin/primary") throw httpError(503);
                if (options.model === "alt/first") throw httpError(502);
            }
            return pipelineResponder()(options);
        });
        await assert.rejects(
            () => planThenExecute.run(stages.ctx),
            (error) => error.status === 502
        );
        assert.deepEqual(stages.calls.map(({ model }) => model), ["pin/primary", "alt/first"]);
    } finally {
        await cleanRouting();
    }
});

test("with no configured fallbackOrder the gate stays closed: one call, null observability", async () => {
    // Failing path: a 5xx propagates after exactly one call — no retry.
    await writeRouting(routingFixture({ activeRouter: null }));
    try {
        const failing = contextWith({ task: "T" }, () => {
            throw httpError(503);
        });
        await assert.rejects(() => planThenExecute.run(failing.ctx));
        assert.equal(failing.calls.length, 1);
        assert.equal(failing.logs.some((line) => line.includes("fell back")), false);
    } finally {
        await cleanRouting();
    }
    // Healthy path: failover disabled, per-stage fields stay null.
    await writeRouting(routingFixture({ activeRouter: null }));
    try {
        const stages = contextWith({ task: "T" }, pipelineResponder());
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, true);
        assert.equal(result.failover.enabled, false);
        assert.deepEqual(result.failover.stages.orchestrate, [{ servedBy: null, fallbackUsed: null }]);
        assert.deepEqual(result.failover.stages.verify, [{ servedBy: null, fallbackUsed: null }]);
    } finally {
        await cleanRouting();
    }
});

test("routerDecide delegation fails over and reports servedBy/fallbackUsed", async () => {
    await writeRouting(routingFixture({ activeRouter: ROUTER_DOC }));
    try {
        const stages = contextWith({ task: "T" }, (options) => {
            if (options.label === "decide") {
                if (options.model === "pin/primary") throw httpError(503);
                return '{"route": "execute", "reason": "cheap task"}';
            }
            throw new Error(`unexpected stage ${options.label}`);
        });
        const result = await routerDecide.run(stages.ctx);
        assert.equal(result.ok, true);
        assert.equal(result.route, "execute");
        assert.equal(result.servedBy, "alt/first");
        assert.equal(result.fallbackUsed, true);
        assert.deepEqual(stages.calls.map(({ model }) => model), ["pin/primary", "alt/first"]);
    } finally {
        await cleanRouting();
    }
});

test("routerDecide reports servedBy/fallbackUsed on the ok:false unparseable path after a failover (issue #876)", async () => {
    await writeRouting(routingFixture({ activeRouter: ROUTER_DOC }));
    try {
        const stages = contextWith({ task: "T" }, (options) => {
            if (options.label === "decide") {
                if (options.model === "pin/primary") throw httpError(503);
                // The alternate answered, but with text naming no valid route.
                return "sorry, I could not decide";
            }
            throw new Error(`unexpected stage ${options.label}`);
        });
        const result = await routerDecide.run(stages.ctx);
        assert.equal(result.ok, false);
        assert.equal(result.router, "failover-lane");
        assert.equal(result.servedBy, "alt/first");
        assert.equal(result.fallbackUsed, true);
        assert.deepEqual(stages.calls.map(({ model }) => model), ["pin/primary", "alt/first"]);
    } finally {
        await cleanRouting();
    }
});

// --- Issue #875: the decide delegation must use the DECIDED router's chain ----
// Before the fix createDelegation always read routing.activeRouter.fallbackOrder,
// so a saved-router-only decide call never failed over, and active A + requested
// B applied A's chain to B's decide call.

const ROUTERS_DIR = join(home, "extensions", "model-router", "routers");

function savedRouterDoc(name, { fallbackOrder }) {
    return {
        version: 1,
        name,
        switching: "manual",
        routes: [{ name: "execute", models: ["pin/primary"], effort: "low" }],
        ...(fallbackOrder ? { fallbackOrder } : {}),
    };
}

async function writeSavedRouter(doc) {
    await mkdir(ROUTERS_DIR, { recursive: true });
    await writeFile(join(ROUTERS_DIR, `${doc.name}.json`), JSON.stringify(doc, null, 2), "utf8");
}

async function cleanSavedRouters() {
    await rm(ROUTERS_DIR, { recursive: true, force: true });
}

test("routerDecide fails over with the saved router's own fallbackOrder when no router is active (issue #875a)", async () => {
    await writeRouting(routingFixture({ activeRouter: null }));
    await writeSavedRouter(savedRouterDoc("saved-lane", { fallbackOrder: ["alt/first"] }));
    try {
        const stages = contextWith({ task: "T" }, (options) => {
            if (options.label === "decide") {
                if (options.model === "pin/primary") throw httpError(503);
                return '{"route": "execute", "reason": "cheap task"}';
            }
            throw new Error(`unexpected stage ${options.label}`);
        });
        const result = await routerDecide.run(stages.ctx);
        assert.equal(result.ok, true);
        assert.equal(result.router, "saved-lane");
        // The chain came from the saved router, not the (absent) active one.
        assert.equal(result.servedBy, "alt/first");
        assert.equal(result.fallbackUsed, true);
        assert.deepEqual(stages.calls.map(({ model }) => model), ["pin/primary", "alt/first"]);
    } finally {
        await cleanRouting();
        await cleanSavedRouters();
    }
});

test("routerDecide fails over with the requested router's chain, not the active router's (issue #875b)", async () => {
    const activeA = { ...ROUTER_DOC, name: "alpha", fallbackOrder: ["alt-a1"] };
    await writeRouting(routingFixture({ activeRouter: activeA }));
    await writeSavedRouter(savedRouterDoc("alpha", { fallbackOrder: ["alt-a1"] }));
    await writeSavedRouter(savedRouterDoc("beta", { fallbackOrder: ["alt-b1", "alt-b2"] }));
    try {
        const stages = contextWith({ task: "T", router: "beta" }, (options) => {
            if (options.label === "decide") {
                if (options.model === "pin/primary") throw httpError(503);
                // Any other model (including A's chain alt-a1) is an error: the
                // fix must walk B's chain, so only alt-b1 may be tried.
                if (options.model === "alt-b1") return '{"route": "execute", "reason": "cheap task"}';
                throw httpError(500);
            }
            throw new Error(`unexpected stage ${options.label}`);
        });
        const result = await routerDecide.run(stages.ctx);
        assert.equal(result.ok, true);
        assert.equal(result.router, "beta");
        assert.equal(result.servedBy, "alt-b1");
        assert.equal(result.fallbackUsed, true);
        assert.deepEqual(stages.calls.map(({ model }) => model), ["pin/primary", "alt-b1"]);
    } finally {
        await cleanRouting();
        await cleanSavedRouters();
    }
});

test("routerDecide keeps the gate closed when the decided router has no fallbackOrder even if the active one does (issue #875 hot path)", async () => {
    await writeRouting(routingFixture({ activeRouter: ROUTER_DOC }));
    await writeSavedRouter(savedRouterDoc("plain-lane", { fallbackOrder: null }));
    try {
        const stages = contextWith({ task: "T", router: "plain-lane" }, (options) => {
            if (options.label === "decide") {
                if (options.model === "pin/primary") throw httpError(503);
                return '{"route": "execute"}';
            }
            throw new Error(`unexpected stage ${options.label}`);
        });
        // B's absent chain means no failover: the 5xx propagates after one call,
        // never A's chain.
        await assert.rejects(() => routerDecide.run(stages.ctx), (error) => error.status === 503);
        assert.deepEqual(stages.calls.map(({ model }) => model), ["pin/primary"]);
        assert.equal(stages.logs.some((line) => line.includes("fell back")), false);
    } finally {
        await cleanRouting();
        await cleanSavedRouters();
    }
});

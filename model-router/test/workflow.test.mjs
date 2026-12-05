import assert from "node:assert/strict";
import * as module from "node:module";
import { mkdtemp, mkdir, rm, writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-workflow-"));
process.env.COPILOT_HOME = home;
await mkdir(join(home, "extensions", "model-router", "artifacts"), { recursive: true });

// module.registerHooks (in-thread) exists only on Node >=22.15; module.register
// (Node >=20.6, deprecated on newer runtimes) is the fallback so the suite also
// runs on the Node 20 CI leg.
if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const { planThenExecute, routerDecide } = await import("../workflow.mjs");

after(async () => {
    await removeTempDir(home);
});

function context(args, orchestrateOutput) {
    const calls = [];
    const phases = [];
    return {
        calls,
        phases,
        ctx: {
            args,
            runId: "test-run",
            phase: (phase) => phases.push(phase),
            log: () => {},
            agent: async (prompt, options) => {
                calls.push({ prompt, ...options });
                if (options.label === "orchestrate") return orchestrateOutput;
                if (options.label === "plan") return "Detailed plan";
                if (options.label.startsWith("exec:")) return `Completed ${options.label}`;
                if (options.label === "verify") return "Verified";
                throw new Error(`Unexpected stage: ${options.label}`);
            },
            pipeline: async (units, runUnit) =>
                Promise.all(units.map((unit, index) => runUnit([], unit, index))),
        },
    };
}

test("workflow schema and execution include all four stages and preserve model overrides", async () => {
    const stages = context(
        {
            task: "Implement the feature",
            targets: ["user target"],
            orchestrateModel: "custom/orchestrate",
            planModel: "custom/plan",
            workerModel: "custom/execute",
            verifyModel: "custom/verify",
        },
        {
            summary: "Separate routing persistence from workflow execution.",
            targets: ["routing.mjs: add the role", "workflow.mjs: route the stage"],
        }
    );

    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, true);
    assert.deepEqual(stages.phases, ["Orchestrate", "Plan", "Execute", "Verify"]);
    assert.deepEqual(stages.calls.map(({ label, model, reasoningEffort }) => ({
        label, model, reasoningEffort,
    })), [
        { label: "orchestrate", model: "custom/orchestrate", reasoningEffort: "high" },
        { label: "plan", model: "custom/plan", reasoningEffort: "max" },
        { label: "exec:0", model: "custom/execute", reasoningEffort: "low" },
        { label: "verify", model: "custom/verify", reasoningEffort: "medium" },
    ]);
    assert.deepEqual(result.targets, ["user target"]);
    assert.deepEqual(result.planningTargets, [
        "routing.mjs: add the role",
        "workflow.mjs: route the stage",
        "user target",
    ]);
    assert.match(stages.calls[0].prompt, /Do not implement changes/);
    assert.match(stages.calls[0].prompt, /pairwise non-overlapping/);
    assert.match(stages.calls[0].prompt, /Group work with dependencies or shared-file conflicts into one target/);
    assert.match(stages.calls[1].prompt, /very detailed plan/);
    assert.match(stages.calls[1].prompt, /Keep parallel execution targets pairwise non-overlapping/);
    assert.match(stages.calls[1].prompt, /routing\.mjs: add the role/);
    assert.equal(planThenExecute.meta.phases.length, 4);
    assert.ok(planThenExecute.meta.argsSchema.properties.orchestrateModel);
});

test("workflow stops before planning if Orchestrate returns invalid output", async () => {
    const stages = context({ task: "Implement the feature" }, { summary: "missing targets" });
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "orchestrate");
    assert.ok(result.orchestrateModel.endsWith("deepseek-v4-flash"));
    assert.equal(result.reason, "Invalid orchestration decomposition or targets");
    assert.deepEqual(stages.phases, ["Orchestrate"]);
    assert.equal(stages.calls.length, 1);
});

// Flexible harness: responder(label, prompt) decides every stage output so each
// test can drive one failure path without re-implementing the plumbing.
function contextWith(args, responder) {
    const calls = [];
    const phases = [];
    return {
        calls,
        phases,
        ctx: {
            args,
            runId: "test-run",
            phase: (phase) => phases.push(phase),
            log: () => {},
            agent: async (prompt, options) => {
                calls.push({ prompt, ...options });
                return responder(options.label, prompt);
            },
            pipeline: async (units, runUnit) =>
                Promise.all(units.map((unit, index) => runUnit([], unit, index))),
        },
    };
}

const orchestration = {
    summary: "Split the work.",
    targets: ["unit-a", "unit-b"],
};

test("missing, blank, or non-string task aborts before any stage runs", async () => {
    for (const task of [undefined, "", "   ", 42, null]) {
        const stages = contextWith({ task }, () => {
            throw new Error("no stage should run without a task");
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, false, `task=${String(task)} should fail`);
        assert.equal(result.reason, "args.task is required");
        assert.deepEqual(stages.phases, []);
        assert.equal(stages.calls.length, 0);
    }
});

test("unparseable orchestration string output aborts with Invalid orchestration JSON", async () => {
    const stages = contextWith({ task: "T" }, (label) => {
        if (label === "orchestrate") return "not-json{";
        throw new Error(`unexpected stage ${label}`);
    });
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "orchestrate");
    assert.equal(result.reason, "Invalid orchestration JSON");
    assert.equal(stages.calls.length, 1);
    assert.deepEqual(stages.phases, ["Orchestrate"]);
});

test("non-object orchestration output (null, number) aborts with invalid decomposition", async () => {
    for (const output of [null, 7]) {
        const stages = contextWith({ task: "T" }, (label) => {
            if (label === "orchestrate") return output;
            throw new Error(`unexpected stage ${label}`);
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, false, `output=${String(output)} should fail`);
        assert.equal(result.stage, "orchestrate");
        assert.equal(result.reason, "Invalid orchestration decomposition or targets");
    }
});

test("orchestrate with empty summary or malformed targets aborts before Plan", async () => {
    const badDecompositions = [
        { summary: "", targets: ["unit-a"] },
        { summary: "   ", targets: ["unit-a"] },
        { summary: "ok", targets: [] },
        { summary: "ok", targets: ["unit-a", ""] },
        { summary: "ok", targets: ["unit-a", 5] },
        { summary: "ok", targets: "unit-a" },
    ];
    for (const bad of badDecompositions) {
        const stages = contextWith({ task: "T" }, (label) => {
            if (label === "orchestrate") return bad;
            throw new Error(`unexpected stage ${label}`);
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, false, `${JSON.stringify(bad)} should fail`);
        assert.equal(result.reason, "Invalid orchestration decomposition or targets");
        assert.equal(stages.calls.length, 1);
    }
});

test("orchestrate summary and targets are trimmed in the result", async () => {
    const stages = contextWith({ task: "T" }, (label) => {
        if (label === "orchestrate") return { summary: "  Split the work.  ", targets: [" unit-a ", "unit-b"] };
        if (label === "plan") return "plan";
        if (label.startsWith("exec:")) return "ok";
        if (label === "verify") return "verdict";
        throw new Error(`unexpected stage ${label}`);
    });
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.orchestration.summary, "Split the work.");
    assert.deepEqual(result.orchestration.targets, ["unit-a", "unit-b"]);
});

test("empty plan output aborts before Execute and preserves the plan model", async () => {
    for (const planOutput of [null, "", undefined]) {
        const stages = contextWith({ task: "T" }, (label) => {
            if (label === "orchestrate") return orchestration;
            if (label === "plan") return planOutput;
            throw new Error(`unexpected stage ${label}`);
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, false, `plan=${String(planOutput)} should fail`);
        assert.equal(result.stage, "plan");
        assert.ok(result.planModel.endsWith("glm5.3-flash"));
        assert.deepEqual(stages.phases, ["Orchestrate", "Plan"]);
        assert.equal(stages.calls.filter((c) => c.label.startsWith("exec:")).length, 0);
    }
});

test("non-string plan output is JSON-serialized and continues to Execute", async () => {
    const stages = contextWith({ task: "T", verify: false }, (label) => {
        if (label === "orchestrate") return orchestration;
        if (label === "plan") return { steps: ["one", "two"] };
        if (label.startsWith("exec:")) return "ok";
        throw new Error(`unexpected stage ${label}`);
    });
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.plan, JSON.stringify({ steps: ["one", "two"] }));
    assert.deepEqual(result.targets, ["unit-a", "unit-b"]);
});

test("verify:false skips the Verify stage and leaves verification null", async () => {
    const stages = contextWith({ task: "T", verify: false }, (label) => {
        if (label === "orchestrate") return orchestration;
        if (label === "plan") return "plan";
        if (label.startsWith("exec:")) return `done ${label}`;
        throw new Error(`unexpected stage ${label}`);
    });
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.verification, null);
    assert.deepEqual(stages.phases, ["Orchestrate", "Plan", "Execute"]);
    assert.equal(stages.calls.some((c) => c.label === "verify"), false);
});

test("null worker output is dropped, counted, and reported to Verify", async () => {
    const stages = contextWith({ task: "T" }, (label, prompt) => {
        if (label === "orchestrate") return { summary: "Two units.", targets: ["unit-a", "unit-b"] };
        if (label === "plan") return "plan";
        if (label === "exec:0") return "done unit-a";
        if (label === "exec:1") return null;
        if (label === "verify") return prompt; // echo the prompt back for inspection
        throw new Error(`unexpected stage ${label}`);
    });
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.droppedUnits, 1);
    assert.deepEqual(result.results, [
        { unit: "unit-a", output: "done unit-a" },
        { unit: "unit-b", output: null },
    ]);
    assert.match(result.verification, /unit: unit-b/);
    assert.match(result.verification, /\(no output returned\)/);
});

test("missing model overrides fall back to configured routing roles", async () => {
    const stages = contextWith({ task: "T" }, (label) => {
        if (label === "orchestrate") return orchestration;
        if (label === "plan") return "plan";
        if (label.startsWith("exec:")) return "ok";
        if (label === "verify") return "verdict";
        throw new Error(`unexpected stage ${label}`);
    });
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, true);
    assert.ok(result.models.orchestrate.endsWith("deepseek-v4-flash"));
    assert.ok(result.models.plan.endsWith("glm5.3-flash"));
    assert.ok(result.models.execute.endsWith("qwen3.8-flash"));
    assert.ok(result.models.verify.endsWith("mimo-v2.6-flash"));
});

test("supplied targets are trimmed, filtered, become execution targets, and merge into planningTargets", async () => {
    const stages = contextWith(
        { task: "  Real task  ", targets: [" supplied-b ", "", "  ", 42, "supplied-a", "unit-a"] },
        (label) => {
            if (label === "orchestrate") return orchestration;
            if (label === "plan") return "plan";
            if (label.startsWith("exec:")) return "ok";
            if (label === "verify") return "verdict";
            throw new Error(`unexpected stage ${label}`);
        }
    );
    const result = await planThenExecute.run(stages.ctx);
    assert.equal(result.ok, true);
    assert.equal(result.task, "Real task");
    assert.deepEqual(result.targets, ["supplied-b", "supplied-a", "unit-a"]);
    assert.deepEqual(result.planningTargets, ["unit-a", "unit-b", "supplied-b", "supplied-a"]);
    const execCalls = stages.calls.filter((c) => c.label.startsWith("exec:"));
    assert.equal(execCalls.length, 3);
    assert.match(execCalls[0].prompt, /Your unit:\nsupplied-b/);
});

// --- Auto-router (activeRouter with switching:"auto") -------------------------

const ROUTING_FILE = join(home, "extensions", "model-router", "artifacts", "routing.json");

const AUTO_ROUTER_FIXTURE = {
    version: 1,
    roles: {
        orchestrate: { model: "custom/orch", effort: "high" },
        plan: { model: "custom/plan", effort: "max" },
        execute: { model: "custom/exec", effort: "low" },
        verify: { model: "custom/verify", effort: "medium" },
    },
    subagents: { agents: {} },
    activeRouter: {
        name: "test-lane",
        switching: "auto",
        routes: [
            { name: "planning", models: ["custom/deep-think"], effort: "high" },
            { name: "cheap-docs", models: ["custom/quick"], effort: "low", when: "documentaci\u00f3n trivial" },
            { name: "verify-checks", models: ["custom/verifier"], effort: "medium" },
        ],
    },
};

async function writeAutoRouterRouting() {
    await writeFile(ROUTING_FILE, JSON.stringify(AUTO_ROUTER_FIXTURE, null, 2), "utf8");
}

async function cleanAutoRouterRouting() {
    await rm(ROUTING_FILE, { force: true });
}

test("auto-router overrides plan model via decider", async () => {
    await writeAutoRouterRouting();
    try {
        const stages = contextWith({ task: "T" }, (label) => {
            if (label === "orchestrate") return orchestration;
            if (label.startsWith("decide:")) return '{"route": "planning", "reason": "design task"}';
            if (label === "plan") return "plan";
            if (label.startsWith("exec:")) return "ok";
            if (label === "verify") return "verdict";
            throw new Error(`unexpected stage ${label}`);
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, true);
        // Plan stage should use the model from the "planning" route
        assert.ok(result.models.plan.endsWith("deep-think"));
        // Verify decider was called for plan stage
        assert.ok(stages.calls.some((c) => c.label === "decide:plan"));
    } finally {
        await cleanAutoRouterRouting();
    }
});

test("auto-router falls back to role model on garbage decide answer", async () => {
    await writeAutoRouterRouting();
    try {
        const stages = contextWith({ task: "T" }, (label) => {
            if (label === "orchestrate") return orchestration;
            if (label.startsWith("decide:")) return "not a valid route name";
            if (label === "plan") return "plan";
            if (label.startsWith("exec:")) return "ok";
            if (label === "verify") return "verdict";
            throw new Error(`unexpected stage ${label}`);
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, true);
        // Should fall back to the role's default model
        assert.ok(result.models.plan.endsWith("plan"));
    } finally {
        await cleanAutoRouterRouting();
    }
});

test("auto-router verify:false skips decide:verify", async () => {
    await writeAutoRouterRouting();
    try {
        const stages = contextWith({ task: "T", verify: false }, (label) => {
            if (label === "orchestrate") return orchestration;
            if (label.startsWith("decide:")) return '{"route": "cheap-docs", "reason": "trivial"}';
            if (label === "plan") return "plan";
            if (label.startsWith("exec:")) return "ok";
            throw new Error(`unexpected stage ${label}`);
        });
        const result = await planThenExecute.run(stages.ctx);
        assert.equal(result.ok, true);
        assert.equal(stages.calls.some((c) => c.label === "decide:verify"), false);
        assert.equal(result.verification, null);
    } finally {
        await cleanAutoRouterRouting();
    }
});

// --- routerDecide workflow ----------------------------------------------------

test("routerDecide resolves router from activeRouter and returns decision", async () => {
    await writeAutoRouterRouting();
    try {
        const stages = contextWith({ task: "revisar el c\u00f3digo" }, (label) => {
            if (label === "decide") return '{"route": "verify-checks", "reason": "revisi\u00f3n"}';
            throw new Error(`unexpected ${label}`);
        });
        const result = await routerDecide.run(stages.ctx);
        assert.equal(result.ok, true);
        assert.equal(result.router, "test-lane");
        assert.equal(result.route, "verify-checks");
        assert.ok(result.model.endsWith("verifier"));
    } finally {
        await cleanAutoRouterRouting();
    }
});

test("routerDecide returns ok:false on unparseable answer", async () => {
    await writeAutoRouterRouting();
    try {
        const stages = contextWith({ task: "T" }, (label) => {
            if (label === "decide") return "no json here";
            throw new Error(`unexpected ${label}`);
        });
        const result = await routerDecide.run(stages.ctx);
        assert.equal(result.ok, false);
        assert.equal(result.router, "test-lane");
    } finally {
        await cleanAutoRouterRouting();
    }
});

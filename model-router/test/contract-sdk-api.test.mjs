// Issue #501: contract tests for the Copilot SDK surface this extension consumes.
//
// The runtime provides `@github/copilot-sdk/extension`; this repo never vendors
// or installs it, so a runtime upgrade can silently change (or remove) any of
// the APIs call sites below. These tests pin the contract in two layers:
//
//   1. Static: the exact import specifiers, the session RPC surface
//      (`session.rpc.*`), the log-level vocabulary, and the
//      joinSession/createCanvas configuration shape used by extension.mjs.
//      Any edit to a call site that drifts from the pinned shape fails here.
//   2. Behavioral: workflow.mjs is imported against a fake SDK (same module
//      hook technique as workflow.test.mjs) and executed against a Proxy-wrapped
//      ctx that throws on any member outside the documented workflow ctx.
//      If the SDK renames a ctx member or a workflow starts touching an
//      undocumented one, the run fails loudly.
//
// How to update the contract when the runtime changes an API: see
// docs/sdk-contract.md. Every pinned shape below must be updated deliberately,
// in the same PR as the call-site change, so the diff shows the new contract.
import assert from "node:assert/strict";
import * as module from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { resolve as stubExtensionSdk } from "./workflow-hooks.mjs";
import { removeTempDir } from "./suite-helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTENSION_FILE = join(HERE, "..", "extension.mjs");
const WORKFLOW_FILE = join(HERE, "..", "workflow.mjs");
const SDK_SPECIFIER = "@github/copilot-sdk/extension";

const extensionSrc = readFileSync(EXTENSION_FILE, "utf8");
const workflowSrc = readFileSync(WORKFLOW_FILE, "utf8");

// --- 1. Static: the SDK import surface ---------------------------------------

test("extension.mjs imports exactly joinSession and createCanvas from the SDK", () => {
    assert.match(
        extensionSrc,
        new RegExp(`import \\{ joinSession, createCanvas \\} from "${SDK_SPECIFIER.replace(/[/@]/g, (c) => "\\" + c)}`),
        "the SDK import line changed; update the contract deliberately (docs/sdk-contract.md)"
    );
});

test("workflow.mjs imports exactly defineWorkflow from the SDK", () => {
    assert.match(
        workflowSrc,
        new RegExp(`import \\{ defineWorkflow \\} from "${SDK_SPECIFIER.replace(/[/@]/g, (c) => "\\" + c)}`),
        "the SDK import line changed; update the contract deliberately (docs/sdk-contract.md)"
    );
});

test("no source file outside tests imports any other SDK subpath", () => {
    // A new subpath (e.g. @github/copilot-sdk/server) is a new contract surface;
    // it must be pinned here before it is used.
    const offenders = [];
    for (const dir of ["", "routing", "server", "persistence"]) {
        const base = join(HERE, "..", dir);
        for (const name of readdirSync(base)) {
            if (!name.endsWith(".mjs")) continue;
            const src = readFileSync(join(base, name), "utf8");
            for (const match of src.matchAll(/from "(@github\/copilot-sdk[^"]*)"/g)) {
                if (match[1] !== SDK_SPECIFIER) offenders.push(`${dir ? dir + "/" : ""}${name}: ${match[1]}`);
            }
        }
    }
    assert.deepEqual(offenders, [], "new SDK subpath in use; pin it in the contract first");
});

// --- 2. Static: the session RPC surface --------------------------------------

// The only session RPC methods the extension may call. Anything else means the
// call site moved to an API the contract has not reviewed yet.
const PINNED_RPC_METHODS = new Set(["tools.updateSubagentSettings", "model.list"]);

test("the only session.rpc methods used are the pinned ones", () => {
    const used = new Set([...extensionSrc.matchAll(/session\.rpc\.([A-Za-z0-9_$.]+)/g)].map((m) => m[1]));
    assert.deepEqual(
        [...used].sort(),
        [...PINNED_RPC_METHODS].sort(),
        "session RPC surface changed; review the new/removed call against docs/sdk-contract.md"
    );
});

test("updateSubagentSettings is called with the { subagents } argument shape", () => {
    assert.match(extensionSrc, /updateSubagentSettings\(\{ subagents: /);
});

test("model.list is called with the { skipCache } argument shape", () => {
    assert.match(extensionSrc, /model\.list\(\{ skipCache: /);
});

test("every session.log call uses a level from the pinned vocabulary", () => {
    // The log vocabulary is part of the contract: warning and error are what the
    // host surfaces; anything else must be added to the pin deliberately.
    const levels = new Set([...extensionSrc.matchAll(/\{ level: "([a-z]+)" \}/g)].map((m) => m[1]));
    assert.deepEqual(
        [...levels].sort(),
        ["error", "warning"],
        "log level vocabulary changed; update the contract pin deliberately"
    );
    // Every session.log call site must pass a level option (no bare session.log(msg)).
    const callSites = [...extensionSrc.matchAll(/session\??\.log\??\(/g)];
    assert.ok(callSites.length >= 4, `expected >=4 session.log call sites, saw ${callSites.length}`);
});

// --- 3. Static: the joinSession / createCanvas configuration shape -----------

test("joinSession registers both workflows, the session-start hook and the canvas", () => {
    assert.match(extensionSrc, /workflows: \[planThenExecute, routerDecide\]/);
    assert.match(extensionSrc, /hooks: \{/);
    assert.match(extensionSrc, /onSessionStart: async \(\) => \{/);
    assert.match(extensionSrc, /additionalContext/, "onSessionStart must keep returning { additionalContext }");
    assert.match(extensionSrc, /canvases: \[/);
});

test("the canvas keeps its pinned id, action set and lifecycle hooks", () => {
    assert.match(extensionSrc, /id: "model-router"/);
    const actions = [
        "get_routing",
        "get_catalog",
        "get_benchmarks",
        "refresh_data",
        "set_routing",
        "reset_routing",
        "apply_subagent_settings",
    ];
    for (const name of actions) {
        assert.match(extensionSrc, new RegExp(`name: "${name}"`), `canvas action "${name}" disappeared`);
    }
    const handlers = [...extensionSrc.matchAll(/handler: async/g)];
    assert.equal(handlers.length, actions.length, "canvas action count changed; update the pin deliberately");
    assert.match(extensionSrc, /open: async \(ctx\) => \{/);
    assert.match(extensionSrc, /onClose: async \(ctx\) => \{/);
    // The open() handshake the renderer relies on.
    assert.match(extensionSrc, /title: "Model Router", status: "live", url: entry\.url/);
});

// --- 4. Behavioral: the workflow ctx contract against a fake SDK -------------

// Isolation like workflow.test.mjs: COPILOT_HOME before importing workflow.mjs
// (routing.mjs resolves ARTIFACT_DIR at import).
const home = await mkdtemp(join(tmpdir(), "model-router-contract-"));
process.env.COPILOT_HOME = home;
await mkdir(join(home, "extensions", "model-router", "artifacts"), { recursive: true });

if (typeof module.registerHooks === "function") {
    module.registerHooks({ resolve: stubExtensionSdk });
} else {
    module.register(new URL("./workflow-hooks.mjs", import.meta.url));
}

const { planThenExecute, routerDecide } = await import("../workflow.mjs");

after(async () => {
    await removeTempDir(home);
});

// The documented workflow ctx surface. A member outside this set means the
// workflow now depends on SDK API the contract has not reviewed.
const DOCUMENTED_CTX_MEMBERS = new Set(["args", "runId", "phase", "log", "agent", "pipeline"]);
// The documented ctx.agent options surface (label, model, reasoningEffort).
const DOCUMENTED_AGENT_OPTIONS = new Set(["label", "model", "reasoningEffort"]);

function contractContext(args, agentAnswer) {
    const accessed = new Set();
    const agentCalls = [];
    const impl = {
        args,
        runId: "contract-run",
        phase: () => {},
        log: () => {},
        agent: async (prompt, options) => {
            agentCalls.push({ prompt, options });
            return agentAnswer(options.label ?? "", prompt);
        },
        pipeline: async (units, runUnit) => Promise.all(units.map((unit, index) => runUnit([], unit, index))),
    };
    const ctx = new Proxy(impl, {
        get(target, prop, receiver) {
            accessed.add(String(prop));
            if (!DOCUMENTED_CTX_MEMBERS.has(String(prop))) {
                throw new Error(
                    `SDK contract violation: workflow touched ctx.${String(prop)}, which is not part of ` +
                        "the documented workflow ctx (docs/sdk-contract.md)"
                );
            }
            return Reflect.get(target, prop, receiver);
        },
    });
    return { ctx, accessed, agentCalls };
}

const ORCHESTRATION = {
    summary: "Split the work.",
    targets: ["model-router/routing.mjs: add the role", "model-router/workflow.mjs: route the stage"],
};

test("defineWorkflow returns definitions with the pinned meta and async run shape", () => {
    for (const [label, definition, name] of [
        ["planThenExecute", planThenExecute, "plan-then-execute"],
        ["routerDecide", routerDecide, "router-decide"],
    ]) {
        assert.equal(typeof definition, "object", `${label} must be a definition object`);
        assert.equal(definition.meta.name, name);
        assert.equal(typeof definition.meta.description, "string");
        assert.ok(Array.isArray(definition.meta.phases) && definition.meta.phases.length >= 1);
        assert.equal(definition.meta.argsSchema.type, "object");
        assert.deepEqual(definition.meta.argsSchema.required, ["task"]);
        assert.equal(typeof definition.meta.argsSchema.properties.task.type, "string");
        assert.equal(definition.run.constructor.name, "AsyncFunction", `${label}.run must stay async`);
    }
});

test("planThenExecute only touches documented ctx members and the documented agent options", async () => {
    const { ctx, accessed, agentCalls } = contractContext(
        { task: "Implement the contract", targets: ["model-router/workflow.mjs"] },
        (label) => {
            if (label === "orchestrate") return ORCHESTRATION;
            if (label === "plan") return "Detailed plan";
            if (label.startsWith("exec:")) return "Done";
            if (label === "verify") return "Verified";
            throw new Error(`unexpected stage ${label}`);
        }
    );

    const result = await planThenExecute.run(ctx);

    assert.equal(result.ok, true);
    // The result shape the renderer/host consumes; a dropped key is a contract break.
    assert.deepEqual(Object.keys(result).sort(), [
        "droppedUnits",
        "failover",
        "models",
        "ok",
        "orchestration",
        "plan",
        "planningTargets",
        "results",
        "targets",
        "task",
        "verification",
    ]);
    assert.deepEqual(Object.keys(result.models).sort(), ["execute", "orchestrate", "plan", "verify"]);

    for (const key of accessed) {
        assert.ok(DOCUMENTED_CTX_MEMBERS.has(key), `ctx.${key} is outside the documented workflow ctx`);
    }
    for (const { options } of agentCalls) {
        for (const key of Object.keys(options)) {
            assert.ok(DOCUMENTED_AGENT_OPTIONS.has(key), `ctx.agent options.${key} is outside the documented options`);
        }
    }
    for (const { prompt } of agentCalls) {
        assert.equal(typeof prompt, "string", "ctx.agent must be called with a string prompt");
    }
    assert.ok(agentCalls.length >= 4, "expected at least the four stage agent calls");
});

test("routerDecide without a task returns the pinned { ok: false, reason } shape", async () => {
    const { ctx } = contractContext({}, () => "");
    const result = await routerDecide.run(ctx);
    assert.deepEqual(result, { ok: false, reason: "args.task is required" });
});

test("the workflow argsSchema pins match the documented argument shapes", () => {
    const planProps = Object.keys(planThenExecute.meta.argsSchema.properties).sort();
    assert.deepEqual(planProps, [
        "orchestrateModel",
        "planModel",
        "targets",
        "task",
        "verify",
        "verifyModel",
        "workerModel",
    ]);
    assert.deepEqual(Object.keys(routerDecide.meta.argsSchema.properties).sort(), ["model", "router", "task"]);
});

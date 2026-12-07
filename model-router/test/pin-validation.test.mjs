// Issue #388: model-id validation for routing pins.
//
// Two layers are covered:
//   1. the pure checks in routing-core.mjs (findInvalidModelPins /
//      assertValidModelPins) against a fixture catalog,
//   2. the persistence behavior: saveRouting refuses a patch whose pins the
//      catalog cannot confirm (ClientError → 400 at the route layer), while a
//      pre-existing invalid pin already on disk keeps loading — warned once,
//      never silently healed away, never blocking an unrelated save.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach, describe, beforeEach } from "node:test";

import { removeTempDir } from "./suite-helpers.mjs";

// COPILOT_HOME is captured at module load (routing-core.mjs), so the sandbox
// home must be set BEFORE the first import of anything under test — hence the
// dynamic imports below instead of static ones.
const home = await mkdtemp(join(tmpdir(), "model-router-pins-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const {
    ClientError,
    assertValidModelPins,
    findInvalidModelPins,
} = await import("../routing-core.mjs");

// ---- Layer 1: pure validation ------------------------------------------------

const MODELS = [
    { id: "nanbuilders/qwen3.6" },
    { id: "nanbuilders/deepseek-v4-flash" },
    { id: "other/deepseek-v4-flash" }, // makes the bare basename ambiguous
    { id: "claude/claude-sonnet-4.5" },
];

test("findInvalidModelPins accepts ids the catalog confirms", () => {
    const routing = {
        roles: {
            plan: { model: "qwen3.6" }, // bare, unique basename → heals
            execute: { model: "nanbuilders/deepseek-v4-flash", fallback: ["claude/claude-sonnet-4.5"] },
        },
        subagents: { agents: { explore: { model: "nanbuilders/qwen3.6" } } },
    };
    assert.deepEqual(findInvalidModelPins(routing, MODELS), []);
    assert.doesNotThrow(() => assertValidModelPins(routing, MODELS));
});

test("findInvalidModelPins flags unknown and ambiguous bare ids with their location", () => {
    const routing = {
        roles: {
            plan: { model: "modelo-fantasma" },
            execute: { fallback: ["nanbuilders/qwen3.6", "deepseek-v4-flash"] },
        },
        subagents: { agents: { explore: { model: "otro-fantasma" } } },
    };
    assert.deepEqual(findInvalidModelPins(routing, MODELS), [
        { where: "roles.plan.model", id: "modelo-fantasma" },
        { where: "roles.execute.fallback[1]", id: "deepseek-v4-flash" },
        { where: "subagents.agents.explore.model", id: "otro-fantasma" },
    ]);
});

test("provider-prefixed ids are always accepted and an empty catalog is a no-op", () => {
    const routing = { roles: { plan: { model: "desconocido/preferido" } } };
    assert.deepEqual(findInvalidModelPins(routing, MODELS), []);
    assert.deepEqual(findInvalidModelPins(routing, []), []);
    assert.deepEqual(findInvalidModelPins(null, MODELS), []);
});

test("assertValidModelPins throws a ClientError naming every bad pin", () => {
    const routing = { roles: { plan: { model: "modelo-fantasma" } } };
    assert.throws(
        () => assertValidModelPins(routing, MODELS),
        (error) => {
            assert.ok(error instanceof ClientError);
            assert.match(error.message, /roles\.plan\.model/);
            assert.match(error.message, /modelo-fantasma/);
            return true;
        }
    );
});

// ---- Layer 2: persistence behavior -------------------------------------------

const CATALOG = [{
    models: [
        { id: "nanbuilders/deepseek-v4-flash" },
        { id: "nanbuilders/glm5.3-flash" },
        { id: "nanbuilders/qwen3.8-flash" },
        { id: "nanbuilders/mimo-v2.6-flash" },
    ],
}];

const { loadRouting, saveRouting, setDefaultCatalogLoader, resetInvalidPinWarnings } =
    await import("../routing.mjs");

const ROUTING_FILE = join(artifacts, "routing.json");

async function writeRoutingFile(config) {
    await writeFile(ROUTING_FILE, `${JSON.stringify(config, null, 2)}\n`);
}

/** Runs `fn` with console.warn captured; returns the captured messages. */
async function captureWarnings(fn) {
    const original = console.warn;
    const captured = [];
    console.warn = (message) => captured.push(String(message));
    try {
        return await fn(captured);
    } finally {
        console.warn = original;
    }
}

describe("pin healing via saveRouting", () => {
    beforeEach(() => setDefaultCatalogLoader(async () => CATALOG));

    // #485: the catalog loader (routing/defaults.mjs) and the invalid-pin
    // warning dedup set (routing-persistence.mjs) are module-level globals
    // shared across every test in this process. Without a per-test teardown,
    // state leaks between tests: a loader left armed by one test, or a
    // warning already recorded in the dedup set, changes what the next test
    // observes. On Node 26 under --experimental-test-coverage this surfaces as
    // an intermittent pin-healing failure that contaminates the coverage run.
    // Resetting both after every test makes each case fully independent of
    // ordering, so the suite is deterministic instead of relying on the
    // loader happening to be re-armed by beforeEach alone.
    afterEach(() => {
        setDefaultCatalogLoader(null);
        resetInvalidPinWarnings();
    });

    after(async () => {
        setDefaultCatalogLoader(null);
        await removeTempDir(home);
    });

    test("loadRouting keeps an unconfirmable pin, warns once, and dedupes", async () => {
        await writeRoutingFile({ version: 1, roles: { plan: { model: "modelo-fantasma" } } });
        resetInvalidPinWarnings();
        const first = await captureWarnings(async (captured) => {
            const routing = await loadRouting();
            assert.equal(routing.roles.plan.model, "modelo-fantasma");
            return captured;
        });
        assert.ok(first.some((message) => message.includes("modelo-fantasma") && message.includes("roles.plan.model")),
            "the unconfirmable pin must be warned about exactly once");
        const second = await captureWarnings(async (captured) => {
            await loadRouting();
            await loadRouting();
            return captured;
        });
        assert.ok(!second.some((message) => message.includes("modelo-fantasma")),
            "the same pin must not warn again on subsequent loads");
    });

    test("saveRouting refuses a patch whose pin the catalog cannot confirm", async () => {
        await writeRoutingFile({ version: 1, roles: { plan: { model: "nanbuilders/qwen3.6" } } });
        const before = await readFile(ROUTING_FILE, "utf8");
        await assert.rejects(
            () => saveRouting({ roles: { execute: { model: "modelo-fantasma" } } }),
            (error) => {
                assert.ok(error instanceof ClientError);
                assert.match(error.message, /roles\.execute\.model/);
                return true;
            }
        );
        const after = await readFile(ROUTING_FILE, "utf8");
        assert.equal(after, before, "a rejected save must not touch routing.json");
    });

    test("saveRouting accepts a valid pin and heals the bare id on write", async () => {
        await writeRoutingFile({ version: 1, roles: { plan: { model: "nanbuilders/qwen3.6" } } });
        const next = await saveRouting({ roles: { execute: { model: "qwen3.8-flash", effort: "low" } } });
        assert.equal(next.roles.execute.model, "nanbuilders/qwen3.8-flash");
        const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
        assert.equal(onDisk.roles.execute.model, "nanbuilders/qwen3.8-flash");
    });

    test("a legacy invalid pin on disk does not block an unrelated save", async () => {
        await writeRoutingFile({ version: 1, roles: { plan: { model: "modelo-fantasma" } } });
        resetInvalidPinWarnings();
        const next = await captureWarnings(async () =>
            saveRouting({ roles: { verify: { model: "mimo-v2.6-flash" } } }));
        assert.equal(next.roles.verify.model, "nanbuilders/mimo-v2.6-flash");
        assert.equal(next.roles.plan.model, "modelo-fantasma", "the legacy pin survives the save");
        const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
        assert.equal(onDisk.roles.plan.model, "modelo-fantasma");
        assert.ok(next.roles.verify.model.includes("mimo-v2.6-flash"));
    });
});

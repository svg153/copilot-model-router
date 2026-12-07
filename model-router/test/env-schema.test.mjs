// Tests for the centralized env schema (issue #495).
// readEnv / readFlag / isTestEnv resolve lazily per call, so importing once at
// the top and mutating process.env inside each test mirrors production usage.
// The stdout warning for a missing critical variable is verified in a subprocess
// because the warning fires at module import time.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const { env, readEnv, readFlag, isTestEnv, ENV_SCHEMA } = await import("../routing/env.mjs");

test("readEnv returns the schema default when the variable is absent", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    assert.equal(readEnv("MODEL_ROUTER_DEBUG_STACK"), "0");
    delete process.env.NODE_ENV;
    assert.equal(readEnv("NODE_ENV"), "");
    delete process.env.COPILOT_ROUTER_FSYNC;
    assert.equal(readEnv("COPILOT_ROUTER_FSYNC"), "0");
});

test("readEnv treats an empty string as unset and falls back to the default", () => {
    process.env.MODEL_ROUTER_DEBUG_STACK = "";
    try {
        assert.equal(readEnv("MODEL_ROUTER_DEBUG_STACK"), "0");
    } finally {
        delete process.env.MODEL_ROUTER_DEBUG_STACK;
    }
});

test("readEnv returns the raw value when the variable is set", () => {
    process.env.MODEL_ROUTER_DEBUG_STACK = "1";
    try {
        assert.equal(readEnv("MODEL_ROUTER_DEBUG_STACK"), "1");
    } finally {
        delete process.env.MODEL_ROUTER_DEBUG_STACK;
    }
});

test("readFlag is true only for the exact value '1'", () => {
    for (const [value, expected] of [
        [undefined, false],
        ["1", true],
        ["0", false],
        ["true", false],
        ["", false],
    ]) {
        if (value === undefined) delete process.env.MODEL_ROUTER_DEBUG_STACK;
        else process.env.MODEL_ROUTER_DEBUG_STACK = value;
        assert.equal(
            readFlag("MODEL_ROUTER_DEBUG_STACK"),
            expected,
            `flag value ${JSON.stringify(value)}`
        );
    }
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
});

test("readFlag is read at call time, never cached at import time", () => {
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    assert.equal(readFlag("MODEL_ROUTER_DEBUG_STACK"), false);
    process.env.MODEL_ROUTER_DEBUG_STACK = "1";
    assert.equal(readFlag("MODEL_ROUTER_DEBUG_STACK"), true);
    delete process.env.MODEL_ROUTER_DEBUG_STACK;
    assert.equal(readFlag("MODEL_ROUTER_DEBUG_STACK"), false);
});

test("isTestEnv reflects the current NODE_ENV value", () => {
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    assert.equal(isTestEnv(), true);
    process.env.NODE_ENV = "production";
    assert.equal(isTestEnv(), false);
    delete process.env.NODE_ENV;
    assert.equal(isTestEnv(), false);
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
});

test("unknown variable names pass through without a schema entry", () => {
    delete process.env.__COPILOT_ROUTER_UNKNOWN_XYZ__;
    assert.equal(readEnv("__COPILOT_ROUTER_UNKNOWN_XYZ__"), "");
    process.env.__COPILOT_ROUTER_UNKNOWN_XYZ__ = "custom";
    try {
        assert.equal(readEnv("__COPILOT_ROUTER_UNKNOWN_XYZ__"), "custom");
    } finally {
        delete process.env.__COPILOT_ROUTER_UNKNOWN_XYZ__;
    }
});

test("every eager schema entry is exposed on the env object", () => {
    for (const [name, entry] of Object.entries(ENV_SCHEMA)) {
        if (!entry.eager) continue;
        assert.ok(Object.hasOwn(env, name), `env must expose ${name}`);
        assert.equal(typeof env[name], "string", `${name} must resolve to a string`);
    }
});

// The warning fires on first access of the eager values, so it is observed in
// a fresh process that imports env.mjs and reads the snapshot.
const IMPORT_ENV =
    `import(${JSON.stringify(new URL("../routing/env.mjs", import.meta.url).href)})` +
    `.then((m) => { void m.env.MODEL_ROUTER_PROVIDER_ID; });`;

function importEnvWith(providerId) {
    const childEnv = { ...process.env };
    delete childEnv.MODEL_ROUTER_PROVIDER_ID;
    if (providerId !== undefined) childEnv.MODEL_ROUTER_PROVIDER_ID = providerId;
    return spawnSync(process.execPath, ["-e", IMPORT_ENV], { encoding: "utf8", env: childEnv });
}

test("a missing critical variable (MODEL_ROUTER_PROVIDER_ID) warns on stdout", () => {
    const result = importEnvWith(undefined);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /\[model-router\] warning: MODEL_ROUTER_PROVIDER_ID is not set/);
});

test("a set critical variable suppresses the warning", () => {
    const result = importEnvWith("custom-prov");
    assert.equal(result.status, 0);
    assert.ok(
        !result.stdout.includes("[model-router] warning:"),
        `must not warn when the provider is set, got: ${JSON.stringify(result.stdout)}`
    );
});

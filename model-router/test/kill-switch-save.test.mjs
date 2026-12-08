// Issue #664: the provider kill-switch (MODEL_ROUTER_DISABLED_PROVIDERS) must
// degrade routing, not block saving. Pin validation (assertValidModelPins in
// saveRouting) and bare-id healing run against the persistence catalog loader
// registered via setDefaultCatalogLoader, which extension.mjs wires with
// killSwitch=false so disabled providers' pins stay valid on disk. Routing
// degradation for disabled providers happens on the request path
// (server/routes.mjs applyProviderKillSwitch), covered by
// provider-kill-switch.test.mjs.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolate routing the same way the other suites do; must be set before
// importing routing.mjs (persistence/paths.mjs resolves COPILOT_HOME at import).
const home = await mkdtemp(join(tmpdir(), "model-router-killswitch-save-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const {
    ClientError,
    ROUTING_FILE,
    loadRouting,
    resetInvalidPinWarnings,
    saveRouting,
    setDefaultCatalogLoader,
} = await import("../routing.mjs");

// The unfiltered catalog the fixed extension wiring hands to the loader.
const FULL_CATALOG = [
    { id: "provider-a", label: "Provider A", models: [{ id: "provider-a/m1", label: "M1" }] },
    { id: "provider-b", label: "Provider B", models: [{ id: "provider-b/m1", label: "M1" }] },
];

let savedKillSwitch;

beforeEach(() => {
    savedKillSwitch = process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    setDefaultCatalogLoader(async () => FULL_CATALOG);
    resetInvalidPinWarnings();
});

after(async () => {
    if (savedKillSwitch === undefined) delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    else process.env.MODEL_ROUTER_DISABLED_PROVIDERS = savedKillSwitch;
    setDefaultCatalogLoader(null);
    resetInvalidPinWarnings();
    await removeTempDir(home);
});

test("a pin of a kill-switched provider saves and survives load", async () => {
    process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "provider-a";
    const next = await saveRouting({ roles: { execute: { model: "provider-a/m1" } } });
    assert.equal(next.roles.execute.model, "provider-a/m1", "the valid pin must not be rejected");
    const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(onDisk.roles.execute.model, "provider-a/m1", "the pin is persisted verbatim");
    const loaded = await loadRouting();
    assert.equal(loaded.roles.execute.model, "provider-a/m1", "the pin survives the next load untouched");
});

test("a nonexistent pin is still rejected while the kill-switch is active", async () => {
    process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "provider-a";
    await assert.rejects(
        () => saveRouting({ roles: { execute: { model: "modelo-fantasma" } } }),
        (error) => {
            assert.ok(error instanceof ClientError);
            assert.match(error.message, /roles\.execute\.model/);
            return true;
        }
    );
});

test("clearing the kill-switch changes nothing about already-saved pins", async () => {
    process.env.MODEL_ROUTER_DISABLED_PROVIDERS = "provider-a";
    await saveRouting({ roles: { plan: { model: "provider-a/m1" } } });
    delete process.env.MODEL_ROUTER_DISABLED_PROVIDERS;
    const next = await saveRouting({ roles: { verify: { model: "provider-b/m1" } } });
    assert.equal(next.roles.plan.model, "provider-a/m1", "the pre-existing pin survives");
    assert.equal(next.roles.verify.model, "provider-b/m1");
});

// Regression guard on the production wiring: the loader extension.mjs
// registers must opt out of the kill-switch (issue #664), otherwise re-filtering
// the validation catalog would silently reintroduce the rejection of valid pins.
test("extension.mjs registers the persistence loader with killSwitch disabled", async () => {
    const source = await readFile(new URL("../extension.mjs", import.meta.url), "utf8");
    assert.match(
        source,
        /setDefaultCatalogLoader\(async \(\) => \(await fetchCatalog\(session, \{ killSwitch: false \}\)\)\.providers\)/,
        "the catalog loader must see the unfiltered catalog"
    );
});

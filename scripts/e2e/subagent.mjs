// Subagent-pin domain: flow 11 — a per-agent model pin (routing.subagents
// .agents.<type>.model) saved over HTTP is persisted to disk, handed to the
// applySubagentSettings hook, projected onto the SubagentSettings wire shape the
// SDK consumes, and reverted by a single POST /undo (issue #335). Issue #430
// split.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function run(ctx) {
    const { harness, artifacts, routing, appliedPins } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { token } = ctx;

    // ---- flow 11: per-agent model pin persisted + honored (issue #335) ----------
    //
    // Role pins are exercised end-to-end by flows 3/8, and the 412 conflict path by
    // flows 5/9, but nothing here drives a *per-subagent* pin (routing.subagents
    // .agents.<type>.model) over the real HTTP server. That is the flow the user
    // cares about ("pins") yet it was only unit-tested. This flow proves it end to
    // end: a pin saved over POST /routing is (a) echoed in the 200 body, (b) readable
    // via GET /routing, (c) on disk in routing.json, (d) handed to the
    // applySubagentSettings hook, (e) projected onto the SubagentSettings wire shape
    // the SDK consumes, and (f) reverted by a single POST /undo.
    //
    // A unique non-builtin type ("e2e-pinned-agent") is used so the before/after
    // state is deterministic: no other flow and none of the first-run defaults ever
    // add it, so undo must remove it. custom/strong exists in STUB_CATALOG, so the
    // pin resolves exactly with no model-healing.
    report(
        "11/15 un pin por subagente se persiste, llega al hook, se proyecta al cable y undo lo revierte",
        await check("flow 11", async () => {
            const PIN_TYPE = "e2e-pinned-agent";
            const PIN_MODEL = "custom/strong";

            // Precondition: nothing before this flow pins our unique agent type.
            const before = await get("routing");
            assert.equal(before.res.status, 200, `GET /routing before pin: ${before.res.status}`);
            assert.equal(before.json.routing.subagents?.agents?.[PIN_TYPE], undefined, "unique agent absent before the save");

            // (a) Save the pin; the 200 must carry it and report the apply hook ran.
            const saved = await post("routing", {
                subagents: { agents: { [PIN_TYPE]: { model: PIN_MODEL, effortLevel: "high", modelPolicy: "required" } } },
            });
            assert.equal(saved.res.status, 200, `routing save (subagent pin): ${saved.text}`);
            assert.equal(saved.json.applied, true, "the stub apply hook reports the settings landed");
            const savedPin = saved.json.routing.subagents?.agents?.[PIN_TYPE];
            assert.equal(savedPin?.model, PIN_MODEL, "the 200 body carries the model pin");
            assert.equal(savedPin?.effortLevel, "high", "effortLevel pin persisted");
            assert.equal(savedPin?.modelPolicy, "required", "modelPolicy pin persisted");
            assert.ok(!saved.text.includes(token), "no token in the subagent-pin save body");
            assertNoPathLeak(saved.text, "the subagent-pin save body");

            // (b) A fresh GET shows the same pin.
            const view = await get("routing");
            assert.equal(view.json.routing.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "GET /routing reflects the subagent pin");
            assert.equal(view.json.revision, saved.json.revision, "GET returns the revision the save produced");

            // (c) The pin is on disk (so it survives a server restart that reloads it).
            const disk = JSON.parse(await readFile(join(artifacts, "routing.json"), "utf8"));
            assert.equal(disk.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "the pin is written to routing.json");

            // (d) loadRouting() reads that disk state fresh — the reload path a restart
            //     takes — and still honors the pin.
            const reloaded = await routing.loadRouting();
            assert.equal(reloaded.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "reload from disk keeps the pin");

            // (e) The apply hook received the full doc carrying the pin (server ->
            //     persistence.mjs notifyAfterPersist -> applySubagentSettings), and the
            //     wire projection the SDK consumes exposes it.
            const lastPush = appliedPins.at(-1);
            assert.equal(lastPush?.subagents?.agents?.[PIN_TYPE]?.model, PIN_MODEL, "applySubagentSettings hook carries the pin");
            const wire = routing.toSubagentSettings(lastPush ?? reloaded);
            assert.equal(wire.agents[PIN_TYPE]?.model, PIN_MODEL, "SubagentSettings wire carries the pin");
            assert.equal(wire.agents[PIN_TYPE]?.modelPolicy, "required", "wire carries modelPolicy");

            // (f) Undo swaps back to the state captured before this save (our unique
            //     agent absent); the hook is fired again with the reverted doc.
            const undo = await post("undo", {});
            assert.equal(undo.res.status, 200, `undo subagent pin: ${undo.text}`);
            assert.equal(undo.json.routing.subagents?.agents?.[PIN_TYPE], undefined, "undo removed the subagent pin");
            const afterUndo = await get("routing");
            assert.equal(afterUndo.json.routing.subagents?.agents?.[PIN_TYPE], undefined, "GET /routing agrees the pin is gone");
            assert.equal(appliedPins.at(-1)?.subagents?.agents?.[PIN_TYPE], undefined, "undo re-fires the hook with the reverted doc");
        })
    );
}

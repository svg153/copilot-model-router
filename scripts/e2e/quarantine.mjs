// Issue #861 (#843 follow-up): corrupt routing.json quarantine + recovery over
// real HTTP. Flow 31 boots a throwaway server on a corrupt routing.json and
// proves the whole startup path end to end: the server starts in safe mode
// (defaults served, one visible diagnostic, the corrupt bytes untouched on
// disk), a subsequent save quarantines the ORIGINAL bytes into
// routing.json.corrupt before overwriting them, and routing.json comes back
// valid. Runs last in the orchestrator: it leaves the disk on the valid file
// it saved and its safe-mode warning is once-per-process, so nothing may run
// after it and depend on either.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { closeServer, STUB_CATALOG } from "./helpers.mjs";
import { ROUTING_BAK_FILE, ROUTING_CORRUPT_FILE, ROUTING_FILE } from "../../model-router/persistence/paths.mjs";

// JSON truncated mid-object: reads as something, parses as nothing — the same
// corruption shape the routing-corrupt-startup unit suite uses.
const CORRUPT_RAW = '{"version": 1, "roles": {';

export async function run(ctx) {
    const { harness, routing, startServer } = ctx;
    const { check, report } = harness;

    report(
        "31/31 Cuarentena y recuperación de routing.json corrupto (#861): arranque en modo seguro sobre bytes corruptos, cuarentena en routing.json.corrupt y guardado posterior válido",
        await check("flow 31", async () => {
            // Corrupt the on-disk state and clear the backup/quarantine so this
            // flow owns the whole disk lifecycle.
            await writeFile(ROUTING_FILE, CORRUPT_RAW, "utf8");
            await rm(ROUTING_BAK_FILE, { force: true });
            await rm(ROUTING_CORRUPT_FILE, { force: true });

            // Re-arm the once-per-process safe-mode warning so this flow's
            // capture sees exactly its own diagnostic.
            routing.resetInvalidPinWarnings();

            const entry = await startServer({
                fetchCatalog: async () => STUB_CATALOG,
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                logError: (error) => {
                    harness.failures.push(`unexpected server error logged (quarantine): ${error?.stack ?? error}`);
                },
            });
            try {
                // The safe-mode warning fires on the first load; capture console.warn
                // around it so the diagnostic is asserted and not mixed into output.
                const warns = [];
                const originalWarn = console.warn;
                console.warn = (...args) => warns.push(args.join(" "));
                let bootRes;
                try {
                    bootRes = await fetch(`${entry.url}routing`);
                } finally {
                    console.warn = originalWarn;
                }

                // 1) The server started: a valid (default) document, no-store.
                assert.equal(bootRes.status, 200, `boot with corrupt routing.json: ${bootRes.status}`);
                assert.equal(bootRes.headers.get("cache-control"), "no-store", "the safe-mode read is no-store");
                const booted = await bootRes.json();
                assert.ok(booted.routing?.roles && Object.keys(booted.routing.roles).length > 0, "defaults are served in safe mode");

                // The degradation is visible and never silent.
                assert.ok(warns.some((w) => /routing\.json está dañado/.test(w)), "the corrupt-file warning is emitted");
                assert.ok(warns.some((w) => /modo seguro/.test(w)), "the safe-mode hint is emitted");
                harness.assertNoPathLeak(warns.join("\n"), "safe-mode warning");

                // 2) The read path never writes: the corrupt bytes are still on
                //    disk and nothing has been quarantined yet.
                assert.equal(await readFile(ROUTING_FILE, "utf8"), CORRUPT_RAW, "the read path leaves the corrupt file untouched");
                assert.equal(existsSync(ROUTING_CORRUPT_FILE), false, "no quarantine before the first write");

                // 3) A subsequent save quarantines the original bytes and leaves a
                //    valid routing.json behind.
                const saved = await fetch(`${entry.url}routing`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                    body: JSON.stringify({ roles: { plan: { model: "custom/flash", effort: "high" } } }),
                });
                const savedText = await saved.text();
                assert.equal(saved.status, 200, `save over corrupt state: ${saved.status}: ${savedText}`);
                assert.equal(await readFile(ROUTING_CORRUPT_FILE, "utf8"), CORRUPT_RAW, "the corrupt bytes are quarantined verbatim");
                const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
                assert.equal(onDisk.roles.plan.model, "custom/flash", "the save produced a valid routing.json");

                // 4) The recovered server keeps serving the new state.
                const after = await fetch(`${entry.url}routing`);
                assert.equal(after.status, 200, `GET /routing after recovery: ${after.status}`);
                const afterJson = await after.json();
                assert.equal(afterJson.routing.roles.plan.model, "custom/flash", "the saved pin is served after recovery");
            } finally {
                await closeServer(entry);
            }
        })
    );
}

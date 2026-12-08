// Coverage-gap domain (issue #516): the flows the audit of the #128 suite found
// missing at the real-HTTP level. Everything here drives the SAME loopback
// server over the SAME throwaway COPILOT_HOME as the other domains — no mocks,
// no network stubs, only injected dependencies (the suite's established style).
//
//   12. undo after a FAILED apply: a rejected /routers/apply (400) leaves no
//       trace on the undo stack — the snapshot swap still walks back to the
//       state from before the last successful save.
//   13. pins with an EMPTY catalog: pin validation is a strict no-op without a
//       catalog, so a save is accepted and every pin is kept verbatim (no
//       healing, no rejection) — and the loader is restored afterwards.
//   14. invalid request bodies over HTTP: malformed JSON -> curated 400, an
//       unsafe router name -> curated 400, and an oversized body fails safely
//       (state unchanged, server still answering) — never a 500, never a leak.
//   15. sanitized 500: a throwaway server whose catalog dependency throws
//       answers GET /catalog with the generic #108 body (nothing else), logs
//       the detail on the machine-local channel, and survives the failure.
//
// Runs last in the orchestrator: flow 13 temporarily swaps the process-wide
// catalog loader and flow 15 boots a second server, so neither may run while
// other domains still expect the stub catalog or a single process.

import assert from "node:assert/strict";
import { GENERIC_INTERNAL_ERROR } from "../../model-router/server/http.mjs";
import { ROUTER, STUB_CATALOG, closeServer } from "./helpers.mjs";

export async function run(ctx) {
    const { harness, routing, startServer, home } = ctx;
    const { get, post, check, report, assertNoPathLeak } = harness;
    const { base, token } = ctx;

    // ---- flow 12: undo after a failed apply ----------------------------------
    //
    // A failed apply (unknown router -> curated 400) must not touch routing.json
    // nor push an undo snapshot: the next undo still swaps back to the state
    // from before the last SUCCESSFUL save, proving the rejected write left the
    // stack untouched.
    report(
        "12/15 undo tras un apply fallido (400): el stack de undo queda intacto",
        await check("flow 12", async () => {
            // Capture the state the next undo must restore, then park a new one.
            const pre = await get("routing");
            assert.equal(pre.res.status, 200);
            const preModel = pre.json.routing.roles.plan.model;
            const parked = await post("routing", { roles: { plan: { model: "custom/strong", effort: "high" } } });
            assert.equal(parked.res.status, 200, `parking save: ${parked.text}`);

            // The failed apply: a router that does not exist is a curated 400.
            const failed = await post("routers/apply", { name: "e2e-ghost-router" });
            assert.equal(failed.res.status, 400, `failed apply: ${failed.res.status}: ${failed.text}`);
            // Issue #688: the wire text is neutral; the stable code localizes it.
            assert.equal(failed.json.code, "router-not-found");
            assert.match(failed.json.error, /does not exist/, "curated message");
            assertNoPathLeak(failed.text, "the failed-apply 400 body");

            // The rejection changed nothing: same revision, same pin on disk view.
            const afterFail = await get("routing");
            assert.equal(afterFail.json.revision, parked.json.revision, "the rejected apply did not advance the revision");
            assert.equal(afterFail.json.routing.roles.plan.model, "custom/strong", "the rejected apply did not touch the pins");

            // Undo walks the stack as if the rejected apply never happened.
            const undo = await post("undo", {});
            assert.equal(undo.res.status, 200, `undo after failed apply: ${undo.text}`);
            assert.equal(undo.json.routing.roles.plan.model, preModel, "undo restored the pre-save state, not the failed apply");
        })
    );

    // ---- flow 13: pins with an empty catalog ---------------------------------
    //
    // Pin validation (assertValidModelPins) and model healing are strict no-ops
    // without a catalog, so with an EMPTY detected catalog a save is accepted and
    // every pin is kept verbatim — a catalog blip must not reject or rewrite the
    // user's pins. The loader is process-wide, so it is restored in a finally.
    report(
        "13/15 pins con catálogo vacío: el guardado se acepta y los pines se conservan tal cual",
        await check("flow 13", async () => {
            routing.setDefaultCatalogLoader(async () => []);
            try {
                const saved = await post("routing", { roles: { plan: { model: "custom/strong", effort: "high" } } });
                assert.equal(saved.res.status, 200, `save with empty catalog: ${saved.text}`);
                assert.equal(saved.json.routing.roles.plan.model, "custom/strong", "the pin survives verbatim (no healing, no rejection)");
                assert.equal(saved.json.routing.roles.plan.effort, "high", "the effort pin survives verbatim");

                const view = await get("routing");
                assert.equal(view.json.routing.roles.plan.model, "custom/strong", "GET /routing agrees");
            } finally {
                routing.setDefaultCatalogLoader(async () => STUB_CATALOG.providers);
            }
        })
    );

    // ---- flow 14: invalid request bodies -> curated errors, never 500 --------
    report(
        "14/15 bodies inválidos sobre HTTP: JSON roto y nombre inseguro -> 400 curado; body sobredimensionado falla a salvo",
        await check("flow 14", async () => {
            // Malformed JSON: readBody raises a ClientError -> curated 400.
            const malformed = await fetch(`${base}routing`, {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Router-Token": token },
                body: "{not-json",
            });
            assert.equal(malformed.status, 400, `malformed JSON: ${malformed.status}`);
            const malformedText = await malformed.text();
            const malformedBody = JSON.parse(malformedText);
            assert.equal(malformedBody.error, "request body is not valid JSON", "curated message, no internals");
            assert.ok(!malformedText.includes(token), "no token leak in the 400 body");
            assertNoPathLeak(malformedText, "the malformed-JSON 400 body");

            // Unsafe router name ("../escape" fails ROUTER_NAME_RE) -> 400.
            const badName = await post("routers/save", { ...ROUTER, name: "../escape" });
            assert.equal(badName.res.status, 400, `unsafe router name: ${badName.text}`);
            assert.match(badName.json.error, /Nombre de router inválido/, "curated ClientError message");
            assertNoPathLeak(badName.text, "the bad-name 400 body");

            // Oversized body (> MAX_BODY_BYTES): readBody destroys the socket, so
            // the client may see a refusal or a reset — the contract is only that
            // the write never lands, no 500 escapes and the server keeps serving.
            const before = await get("routing");
            const oversized = JSON.stringify({ roles: { plan: { model: "custom/flash" } }, padding: "x".repeat(300 * 1024) });
            let oversizedStatus = null;
            try {
                const res = await fetch(`${base}routing`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Router-Token": token },
                    body: oversized,
                });
                oversizedStatus = res.status;
                await res.text();
            } catch {
                oversizedStatus = "connection-refused"; // expected shape: the socket was destroyed
            }
            assert.notEqual(oversizedStatus, 500, `oversized body must never answer 500, got ${oversizedStatus}`);
            const after = await get("routing");
            assert.equal(after.res.status, 200, "the server still answers after the oversized request");
            assert.equal(after.json.revision, before.json.revision, "the oversized write never landed");
        })
    );

    // ---- flow 15: sanitized 500 from a throwing dependency -------------------
    //
    // A throwaway server whose fetchCatalog throws proves the #108 contract over
    // real HTTP: the client gets ONLY the generic error (no stack, no paths, no
    // token), the detail goes to the injected machine-local log channel, and the
    // process survives the failure.
    report(
        "15/15 un 500 sanitizado: dependencia que lanza -> body genérico #108, detalle solo en el log, servidor vivo",
        await check("flow 15", async () => {
            const boomErrors = [];
            const boomEntry = await startServer({
                fetchCatalog: async () => {
                    throw new Error(`catalog exploded near ${home}`); // path embedded on purpose: it must never reach the client
                },
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                logError: (error) => {
                    boomErrors.push(error);
                },
            });
            try {
                const res = await fetch(`${boomEntry.url}catalog`);
                assert.equal(res.status, 500, `throwing catalog dependency: ${res.status}`);
                const text = await res.text();
                const body = JSON.parse(text);
                // Issue #688: the generic 500 also carries its stable code.
                assert.deepEqual(Object.keys(body), ["error", "code"], "the 500 body holds nothing but the generic error and its code");
                assert.equal(body.error, GENERIC_INTERNAL_ERROR, "the generic #108 message, verbatim");
                assert.equal(body.code, "internal-error");
                assert.equal(res.headers.get("cache-control"), "no-store", "the 500 is no-store");
                assert.ok(!text.includes(home), "the 500 body never leaks the temp home path");
                assertNoPathLeak(text, "the sanitized 500 body");
                assert.ok(boomErrors.length >= 1, "the failure detail reached the machine-local log channel");

                // The server survived: an unrelated endpoint still answers.
                const alive = await fetch(`${boomEntry.url}routing`);
                assert.equal(alive.status, 200, "the server keeps serving after the sanitized 500");
            } finally {
                await closeServer(boomEntry);
            }
        })
    );
}

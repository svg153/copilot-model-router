// SSE streaming + catalog-over-HTTP domain (issue #839): flows 28-30 — the
// real end-to-end coverage the suite was missing for the two streaming/HTTP
// surfaces:
//
//   A. flow 28: the full SSE lifecycle over HTTP against a throwaway server
//      booted with a short heartbeat: connect (Bearer token), receive the
//      retry + connected frames, receive heartbeat comment frames, receive a
//      `routing` broadcast frame triggered by a real POST /routing, then a
//      clean disconnect — the server frees the SSE slot and clears the
//      heartbeat timer (nothing left hanging behind).
//   B. flow 29: GET /catalog answers with the expected wire shape (providers
//      -> models, source, fetchedAt, diagnostics.modelCount coherent with the
//      model total) and Cache-Control: no-store.
//   C. flow 30: single-flight coalescing of catalog refresh=1 (issue #836/#640
//      contract over the wire): N concurrent GET /catalog?refresh=1 requests
//      collapse into ONE upstream download, every caller receives the same
//      snapshot, and a subsequent fresh read runs its own flight (the key
//      separates refresh from fresh, #662).

import assert from "node:assert/strict";
import { closeServer, STUB_CATALOG } from "./helpers.mjs";
import { singleFlight } from "../../model-router/single-flight.mjs";

/** Short heartbeat so flow 28 observes a `: ping` frame within the flow budget. */
const SSE_HEARTBEAT_MS = 60;
/** Wall-clock budget for waiting on stream frames / cleanup inside one flow. */
const FLOW_DEADLINE_MS = 15_000;

export async function run(ctx) {
    const { harness, startServer } = ctx;
    const { get, check, report } = harness;
    const { token } = ctx;

    // ---- flow 28: SSE connect -> heartbeat + broadcast -> clean disconnect ----
    report(
        "28/30 Ciclo SSE completo (#839): connect con Bearer, frames retry/connected y heartbeats, broadcast de un POST /routing y cierre limpio sin plaza ni timer colgados",
        await check("flow 28", async () => {
            const entry = await startServer({
                fetchCatalog: async () => STUB_CATALOG,
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                logError: (error) => {
                    throw new Error(`unexpected server error logged: ${error?.stack ?? error}`);
                },
                sseHeartbeatMs: SSE_HEARTBEAT_MS,
            });
            const controller = new AbortController();
            try {
                const res = await fetch(`${entry.url}events`, {
                    headers: { Authorization: `Bearer ${entry.token}` },
                    signal: controller.signal,
                });
                assert.equal(res.status, 200, `GET /events: ${res.status}`);
                assert.match(res.headers.get("content-type") || "", /text\/event-stream/, "the stream opens as text/event-stream");
                assert.equal(res.headers.get("cache-control"), "no-store", "the stream is no-store");
                assert.equal(entry.clients.size, 1, "the authenticated stream occupies exactly one slot");

                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let seen = "";
                const deadline = () => Date.now() + FLOW_DEADLINE_MS;
                const readUntil = async (predicate, what) => {
                    while (!predicate(seen)) {
                        if (Date.now() > deadline()) {
                            throw new Error(`timed out waiting for ${what}; saw: ${JSON.stringify(seen.slice(0, 300))}`);
                        }
                        const { value, done } = await reader.read();
                        if (done) throw new Error(`stream ended before ${what}; saw: ${JSON.stringify(seen.slice(0, 300))}`);
                        seen += decoder.decode(value, { stream: true });
                    }
                };

                // Connect frames: reconnect hint + the `: connected` comment.
                await readUntil((s) => s.includes("retry:") && s.includes(": connected"), "the retry + connected frames");
                // Heartbeat comment frames on the short interval.
                assert.equal(entry.heartbeats.size, 1, "the heartbeat timer is registered");
                await readUntil((s) => s.includes(": ping"), "a heartbeat frame");

                // A real routing save broadcasts a `routing` frame to the stream.
                const post = await fetch(`${entry.url}routing`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                    body: "{}",
                });
                assert.equal(post.status, 200, `POST /routing: ${post.status}`);
                const postBody = await post.json();
                await readUntil((s) => s.includes("event: routing"), "the routing broadcast frame");
                const frame = seen.slice(seen.indexOf("event: routing"));
                const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
                assert.ok(dataLine, "the routing frame carries a data line");
                const payload = JSON.parse(dataLine.slice("data: ".length));
                assert.equal(payload.revision, postBody.revision, "the broadcast carries the landed revision");
                assert.ok(payload.routing, "the broadcast carries the saved routing");

                // Clean disconnect: the abort closes the socket, and the server
                // must free the slot AND clear the heartbeat timer (no leak).
                controller.abort();
                const cleanupDeadline = Date.now() + 5_000;
                while ((entry.clients.size > 0 || entry.heartbeats.size > 0) && Date.now() < cleanupDeadline) {
                    await new Promise((resolve) => { setTimeout(resolve, 50); });
                }
                assert.equal(entry.clients.size, 0, "the disconnect frees the SSE slot");
                assert.equal(entry.heartbeats.size, 0, "the disconnect clears the heartbeat timer");

                // Restore the routing state this flow perturbed on the shared
                // throwaway COPILOT_HOME (undo lands the pre-save snapshot).
                const undo = await fetch(`${entry.url}undo`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
                    body: "{}",
                });
                assert.equal(undo.status, 200, `POST /undo: ${undo.status}`);
            } finally {
                await closeServer(entry);
            }
        })
    );

    // ---- flow 29: GET /catalog wire shape + no-store --------------------------
    report(
        "29/30 GET /catalog (#839): forma esperada del payload (providers->models, source, fetchedAt, diagnostics.modelCount coherente) y Cache-Control no-store",
        await check("flow 29", async () => {
            const out = await get("catalog");
            assert.equal(out.res.status, 200, `GET /catalog: ${out.res.status}`);
            assert.equal(out.res.headers.get("cache-control"), "no-store", "the catalog reply is no-store");

            const { catalog, diagnostics } = out.json;
            assert.ok(Array.isArray(catalog.providers) && catalog.providers.length, "providers listed");
            for (const provider of catalog.providers) {
                assert.equal(typeof provider.id, "string", "every provider has an id");
                assert.equal(typeof provider.label, "string", "every provider has a label");
                assert.ok(Array.isArray(provider.models), `provider «${provider.id}» lists models`);
                for (const model of provider.models) {
                    assert.equal(typeof model.id, "string", "every model has an id");
                    assert.equal(typeof model.label, "string", "every model has a label");
                    assert.equal(typeof model.vendor, "string", "every model has a vendor");
                    assert.equal(typeof model.tier, "string", "every model has a tier");
                }
            }
            assert.equal(catalog.source, STUB_CATALOG.source, "the catalog reports its source");
            assert.equal(typeof catalog.fetchedAt, "string", "the catalog reports fetchedAt");
            assert.ok(diagnostics, "diagnostics present");
            const modelCount = catalog.providers.reduce((total, p) => total + p.models.length, 0);
            assert.equal(diagnostics.modelCount, modelCount, "diagnostics.modelCount matches the served models");
            assert.ok(!out.text.includes(token), "no token in the catalog payload");
        })
    );

    // ---- flow 30: refresh=1 single-flight coalescing over HTTP ----------------
    report(
        "30/30 Coalescencia single-flight de /catalog?refresh=1 (#839/#836): N peticiones concurrentes -> 1 descarga upstream, todas reciben el mismo snapshot y una lectura fresh corre su propio vuelo",
        await check("flow 30", async () => {
            // Mirror the production wiring (extension.mjs): the injected
            // fetchCatalog wraps the core single-flight coalescer, keyed by the
            // refresh semantics, over a counting "upstream" that holds the
            // flight open long enough for concurrent requests to coalesce.
            let upstreamCalls = 0;
            const coalesced = singleFlight(
                async () => {
                    upstreamCalls += 1;
                    await new Promise((resolve) => { setTimeout(resolve, 120); });
                    return { ...STUB_CATALOG, fetchedAt: new Date().toISOString() };
                },
                (opts) => (opts?.refresh ? "refresh" : "fresh")
            );
            const entry = await startServer({
                fetchCatalog: (opts) => coalesced(opts),
                fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
                applySubagentSettings: async () => true,
                logError: (error) => {
                    throw new Error(`unexpected server error logged: ${error?.stack ?? error}`);
                },
            });
            try {
                const N = 4;
                const responses = await Promise.all(
                    Array.from({ length: N }, () => fetch(`${entry.url}catalog?refresh=1`))
                );
                for (const res of responses) {
                    assert.equal(res.status, 200, `GET /catalog?refresh=1: ${res.status}`);
                    assert.equal(res.headers.get("cache-control"), "no-store", "the refresh reply is no-store");
                }
                assert.equal(upstreamCalls, 1, `${N} concurrent refresh=1 requests coalesced into one upstream download`);
                const bodies = await Promise.all(responses.map((res) => res.json()));
                const snapshots = new Set(bodies.map((body) => body.catalog.fetchedAt));
                assert.equal(snapshots.size, 1, "every coalesced caller receives the same snapshot");

                // Key separation (#662): a fresh read after the refresh flight
                // settled runs its own upstream fetch instead of reusing it.
                const fresh = await fetch(`${entry.url}catalog`);
                assert.equal(fresh.status, 200, `GET /catalog: ${fresh.status}`);
                assert.equal(upstreamCalls, 2, "a subsequent fresh read runs its own upstream flight");
            } finally {
                await closeServer(entry);
            }
        })
    );
}

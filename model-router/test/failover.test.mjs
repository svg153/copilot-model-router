// Issue #838: opt-in provider failover chains. Unit coverage for the
// acceptance criteria: failover on 503/timeout, NO failover on 4xx, NO
// failover when fallbackOrder is empty, at-most-one retry, and transparency
// (servedBy + attempts trail — never a silent switch). Plus the config
// plumbing: normalizeRouterDoc validation and the applied-router snapshot.

import assert from "node:assert/strict";
import test from "node:test";
import {
    ClientError,
    parseFallbackOrder,
    isFailoverableError,
    runWithFailover,
    createFailoverRunner,
    normalizeRouterDoc,
    applyRouterPatch,
    policyProse,
} from "../routing.mjs";

// --- helpers -----------------------------------------------------------------

const httpError = (status) => Object.assign(new Error(`upstream answered ${status}`), { status });
const timeoutError = () => Object.assign(new Error("provider stalled"), { name: "TimeoutError" });

function countingCall(responses) {
    // responses: model -> "ok" | Error (thrown); tracks how often each model ran.
    const calls = [];
    const call = async (model) => {
        calls.push(model);
        const outcome = responses[model];
        if (outcome instanceof Error) throw outcome;
        return { served: model };
    };
    return { call, calls };
}

// --- isFailoverableError -------------------------------------------------------

test("isFailoverableError: 5xx statuses fail over", () => {
    assert.equal(isFailoverableError(httpError(500)), true);
    assert.equal(isFailoverableError(httpError(503)), true);
    assert.equal(isFailoverableError(httpError(599)), true);
    // statusCode alias (http.ClientResponse convention) also counts.
    assert.equal(isFailoverableError(Object.assign(new Error("x"), { statusCode: 502 })), true);
});

test("isFailoverableError: timeout-shaped errors fail over", () => {
    assert.equal(isFailoverableError(timeoutError()), true);
    assert.equal(isFailoverableError(Object.assign(new Error("x"), { name: "AbortError" })), true);
    assert.equal(isFailoverableError(Object.assign(new Error("x"), { code: "ETIMEDOUT" })), true);
    assert.equal(isFailoverableError(Object.assign(new Error("x"), { timeout: true })), true);
});

test("isFailoverableError: AbortError with an aborted caller signal never fails over (issue #853)", () => {
    const controller = new AbortController();
    controller.abort();
    const userAbort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    assert.equal(isFailoverableError(userAbort, controller.signal), false);
});

test("isFailoverableError: network-shaped AbortError without an aborted signal still fails over (issue #853)", () => {
    const networkAbort = Object.assign(new Error("socket aborted"), { name: "AbortError" });
    assert.equal(isFailoverableError(networkAbort), true, "no signal at all: failoverable as before");
    assert.equal(isFailoverableError(networkAbort, new AbortController().signal), true, "signal present but not aborted");
});

test("isFailoverableError: 4xx, ClientError and unclassed errors never fail over", () => {
    assert.equal(isFailoverableError(httpError(400)), false);
    assert.equal(isFailoverableError(httpError(404)), false);
    assert.equal(isFailoverableError(httpError(429)), false);
    assert.equal(isFailoverableError(new ClientError("pin inválido", "pins-unconfirmed")), false);
    assert.equal(isFailoverableError(new Error("plain failure")), false);
    assert.equal(isFailoverableError(undefined), false);
    assert.equal(isFailoverableError(null), false);
});

// --- parseFallbackOrder --------------------------------------------------------

test("parseFallbackOrder: trims, dedupes, drops non-strings and empties", () => {
    assert.deepEqual(parseFallbackOrder([" b ", "a", "b", "", "  "]), ["b", "a"]);
    assert.deepEqual(parseFallbackOrder([42, null, "ok"]), ["ok"]);
});

test("parseFallbackOrder: non-array input degrades to no failover", () => {
    assert.deepEqual(parseFallbackOrder(undefined), []);
    assert.deepEqual(parseFallbackOrder("prov/m1"), []);
    assert.deepEqual(parseFallbackOrder({ a: 1 }), []);
});

// --- runWithFailover: the acceptance criteria ----------------------------------

test("failover on 503: the first alternate serves and the result says so", async () => {
    const { call, calls } = countingCall({ "prov/a": httpError(503), "prov/b": "ok" });
    const out = await runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/b"] });
    assert.deepEqual(calls, ["prov/a", "prov/b"], "primary first, then the alternate once");
    assert.equal(out.servedBy, "prov/b", "the response names who actually served");
    assert.equal(out.fallbackUsed, true);
    assert.deepEqual(out.result, { served: "prov/b" });
    assert.equal(out.attempts.length, 2);
    assert.deepEqual(
        out.attempts.map((a) => [a.model, a.outcome]),
        [["prov/a", "failed"], ["prov/b", "ok"]],
        "the attempts trail keeps the failover traceable"
    );
});

test("failover on timeout: a stalled provider retries onto the alternate", async () => {
    const { call, calls } = countingCall({ "prov/a": timeoutError(), "prov/b": "ok" });
    const out = await runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/b"] });
    assert.deepEqual(calls, ["prov/a", "prov/b"]);
    assert.equal(out.servedBy, "prov/b");
    assert.equal(out.fallbackUsed, true);
});

test("no failover on user abort: a caller-aborted AbortError propagates, the alternate is never touched (issue #853)", async () => {
    const controller = new AbortController();
    controller.abort();
    const abortError = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    const { call, calls } = countingCall({ "prov/a": abortError, "prov/b": "ok" });
    await assert.rejects(
        runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/b"], signal: controller.signal }),
        (err) => err === abortError,
        "the caller's abort propagates untouched"
    );
    assert.deepEqual(calls, ["prov/a"], "no retry after the user cancelled");
});

test("failover on user abort is blocked even when the error looks like a provider fault (issue #853)", async () => {
    const controller = new AbortController();
    controller.abort();
    const { call, calls } = countingCall({ "prov/a": httpError(503), "prov/b": "ok" });
    await assert.rejects(
        runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/b"], signal: controller.signal }),
        "an aborted signal stops the chain whatever the error shape"
    );
    assert.deepEqual(calls, ["prov/a"]);
});

test("failover still retries a network-shaped AbortError when the caller signal is NOT aborted (issue #853)", async () => {
    const networkAbort = Object.assign(new Error("socket aborted"), { name: "AbortError" });
    const { call, calls } = countingCall({ "prov/a": networkAbort, "prov/b": "ok" });
    const out = await runWithFailover({
        call,
        model: "prov/a",
        fallbackOrder: ["prov/b"],
        signal: new AbortController().signal,
    });
    assert.deepEqual(calls, ["prov/a", "prov/b"], "no user abort: the chain runs as before");
    assert.equal(out.servedBy, "prov/b");
    assert.equal(out.fallbackUsed, true);
});

test("createFailoverRunner honours the caller signal: no retry after an abort (issue #853)", async () => {
    const controller = new AbortController();
    controller.abort();
    let bCalls = 0;
    const runner = createFailoverRunner({
        call: async (model) => {
            if (model === "prov/a") throw Object.assign(new Error("aborted"), { name: "AbortError" });
            bCalls += 1;
            return { served: model };
        },
    });
    await assert.rejects(runner.run("prov/a", ["prov/b"], controller.signal));
    assert.equal(bCalls, 0, "the alternate is never touched after a user abort");
});

test("no failover on 4xx: the provider's answer is definitive and rethrown", async () => {
    const error = httpError(400);
    const { call, calls } = countingCall({ "prov/a": error, "prov/b": "ok" });
    await assert.rejects(
        runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/b"] }),
        (err) => err === error,
        "the original 4xx error propagates untouched"
    );
    assert.deepEqual(calls, ["prov/a"], "the alternate is never touched on 4xx");
});

test("no failover on ClientError: validation errors are not provider faults", async () => {
    const error = new ClientError("pin inválido", "pins-unconfirmed");
    const { call, calls } = countingCall({ "prov/a": error, "prov/b": "ok" });
    await assert.rejects(
        runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/b"] }),
        (err) => err === error
    );
    assert.deepEqual(calls, ["prov/a"]);
});

test("no failover when fallbackOrder is empty: the error propagates as before", async () => {
    const error = httpError(503);
    const { call, calls } = countingCall({ "prov/a": error });
    await assert.rejects(runWithFailover({ call, model: "prov/a" }), (err) => err === error);
    await assert.rejects(
        runWithFailover({ call, model: "prov/a", fallbackOrder: [] }),
        (err) => err === error
    );
    assert.deepEqual(calls, ["prov/a", "prov/a"], "one attempt per run, no retry");
});

test("at-most-one retry: a failing chain stops after the first alternate", async () => {
    const last = httpError(503);
    const failing = countingCall({ "prov/a": last, "prov/b": last });
    await assert.rejects(
        runWithFailover({ call: failing.call, model: "prov/a", fallbackOrder: ["prov/b", "prov/c"] }),
        (err) => err === last,
        "the last error propagates"
    );
    assert.deepEqual(failing.calls, ["prov/a", "prov/b"], "prov/c is never tried");
});

test("the alternate equal to the pin is ignored: no silent self-retry", async () => {
    const error = httpError(503);
    const { call, calls } = countingCall({ "prov/a": error });
    await assert.rejects(
        runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/a", "prov/a"] }),
        (err) => err === error
    );
    assert.deepEqual(calls, ["prov/a"], "retrying the same provider is not a failover");
});

test("happy path: no fallback involved, servedBy is the pin", async () => {
    const { call, calls } = countingCall({ "prov/a": "ok" });
    const out = await runWithFailover({ call, model: "prov/a", fallbackOrder: ["prov/b"] });
    assert.equal(out.servedBy, "prov/a");
    assert.equal(out.fallbackUsed, false);
    assert.deepEqual(calls, ["prov/a"]);
});

test("runWithFailover rejects a missing call or pin", async () => {
    await assert.rejects(runWithFailover({ model: "prov/a" }), TypeError);
    await assert.rejects(runWithFailover({ call: async () => "ok" }), TypeError);
    await assert.rejects(runWithFailover({ call: async () => "ok", model: "  " }), TypeError);
});

// --- createFailoverRunner: single-flight coalescing (builds on issue #836) -----

test("createFailoverRunner coalesces concurrent attempts onto the same provider", async () => {
    let aCalls = 0;
    let bCalls = 0;
    const call = async (model) => {
        // Yield so both runs are already in flight when the first settles.
        await new Promise((resolve) => { setImmediate(resolve); });
        if (model === "prov/a") {
            aCalls += 1;
            throw httpError(503);
        }
        bCalls += 1;
        return { served: model };
    };
    const runner = createFailoverRunner({ call });
    const results = await Promise.all([
        runner.run("prov/a", ["prov/b"]),
        runner.run("prov/a", ["prov/b"]),
        runner.run("prov/a", ["prov/b"]),
    ]);
    assert.equal(aCalls, 1, "three concurrent runs share ONE primary flight");
    assert.equal(bCalls, 1, "all three failovers share ONE alternate flight");
    for (const out of results) {
        assert.equal(out.servedBy, "prov/b");
        assert.equal(out.fallbackUsed, true);
    }
});

test("createFailoverRunner keeps distinct models on independent flights", async () => {
    const seen = [];
    const runner = createFailoverRunner({
        call: async (model) => {
            seen.push(model);
            await new Promise((resolve) => { setImmediate(resolve); });
            return { served: model };
        },
    });
    const [x, y] = await Promise.all([runner.run("prov/a"), runner.run("prov/b")]);
    assert.equal(x.servedBy, "prov/a");
    assert.equal(y.servedBy, "prov/b");
    assert.deepEqual(seen.sort(), ["prov/a", "prov/b"]);
});

test("createFailoverRunner rejects a missing call function", () => {
    assert.throws(() => createFailoverRunner({}), TypeError);
});

// --- config plumbing: normalizeRouterDoc ---------------------------------------

const CATALOG = [
    {
        id: "prov",
        label: "Provider",
        ordering: 1,
        models: [
            { id: "prov/m1", label: "M1" },
            { id: "prov/m2", label: "M2" },
        ],
    },
];

// normalizeRouterDoc takes the flat model list (modelsFromCatalog shape).
const MODELS = CATALOG.flatMap((group) => group.models);

function baseRouterDoc(extra = {}) {
    return {
        name: "fail-test",
        routes: [{ name: "plan", models: ["prov/m1"] }],
        ...extra,
    };
}

test("normalizeRouterDoc: fallbackOrder is validated, resolved and preserved", () => {
    const doc = normalizeRouterDoc(baseRouterDoc({ fallbackOrder: ["prov/m2", " prov/m2 "] }), MODELS);
    assert.deepEqual(doc.fallbackOrder, ["prov/m2"], "deduped and resolved against the catalog");
});

test("normalizeRouterDoc: absent fallbackOrder stays absent (default = no failover)", () => {
    const doc = normalizeRouterDoc(baseRouterDoc(), MODELS);
    assert.equal("fallbackOrder" in doc, false);
});

test("normalizeRouterDoc: non-array or non-string fallbackOrder is a ClientError", () => {
    assert.throws(
        () => normalizeRouterDoc(baseRouterDoc({ fallbackOrder: "prov/m2" }), MODELS),
        (err) => err instanceof ClientError && err.code === "invalid-router-doc"
    );
    assert.throws(
        () => normalizeRouterDoc(baseRouterDoc({ fallbackOrder: [42] }), MODELS),
        (err) => err instanceof ClientError && err.code === "invalid-router-doc"
    );
});

test("normalizeRouterDoc: strict save refuses unconfirmed fallback ids; lenient load keeps them", () => {
    // Bare ids must match the catalog; slash-shaped ids are accepted verbatim.
    assert.throws(
        () => normalizeRouterDoc(baseRouterDoc({ fallbackOrder: ["ghost"] }), MODELS),
        (err) => err instanceof ClientError && err.code === "pins-unconfirmed"
    );
    // No catalog (lenient load path): the id is kept verbatim.
    const doc = normalizeRouterDoc(baseRouterDoc({ fallbackOrder: ["ghost/m9"] }));
    assert.deepEqual(doc.fallbackOrder, ["ghost/m9"]);
});

// --- config plumbing: applyRouterPatch + policyProse ----------------------------

test("applyRouterPatch: the applied-router snapshot carries fallbackOrder", () => {
    const router = {
        name: "fail-test",
        switching: "manual",
        routes: [{ name: "plan route", models: ["prov/m1"] }],
        fallbackOrder: ["prov/m2"],
    };
    const { patch } = applyRouterPatch(router, CATALOG);
    assert.deepEqual(patch.activeRouter.fallbackOrder, ["prov/m2"]);
});

test("applyRouterPatch: routers without fallbackOrder snapshot without the key", () => {
    const router = {
        name: "plain",
        switching: "manual",
        routes: [{ name: "plan route", models: ["prov/m1"] }],
    };
    const { patch } = applyRouterPatch(router, CATALOG);
    assert.equal("fallbackOrder" in patch.activeRouter, false);
});

test("policyProse: an active router with fallbackOrder states the failover (no silent switch)", () => {
    const routing = {
        roles: {
            orchestrate: { model: "prov/m1", effort: "low" },
            plan: { model: "prov/m1", effort: "low" },
            execute: { model: "prov/m1" },
            verify: { model: "prov/m1" },
        },
        activeRouter: {
            name: "fail-test",
            switching: "manual",
            routes: [{ name: "plan route", models: ["prov/m1"], enforcement: "preferred" }],
            fallbackOrder: ["prov/m2"],
        },
    };
    const prose = policyProse(routing, CATALOG);
    assert.match(prose, /Failover order:.*prov\/m2/s);
    assert.match(prose, /no silent switch/);
});

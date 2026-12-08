// Issue #108: the loopback HTTP APIs must never echo raw Node/SDK errors.
// Unexpected failures reply with one generic message (the detail goes only to
// the injected extension log channel), while the closed set of curated
// ClientError messages keeps flowing to the canvas unchanged.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

// Same isolation as get-hardening.test.mjs: COPILOT_HOME before the import.
const home = await mkdtemp(join(tmpdir(), "model-router-108-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");

// Stand-in for a raw internal failure: a filesystem path and an SDK-shaped
// message that must never appear in an HTTP response.
const LEAK_MARKER = "ENOENT: no such file or directory, open 'C:\\Users\\tester\\secrets\\router-token.json'";
// Issue #688: the generic 500 ships neutral EN text + a stable code.
const GENERIC_PATTERN = /^Internal server error/;

const stubCatalog = {
    providers: [
        {
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

let catalogFail = false;
let settingsFail = false;
const logged = [];
let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => {
            if (catalogFail) throw new TypeError(LEAK_MARKER);
            return stubCatalog;
        },
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => {
            if (settingsFail) throw new RangeError(LEAK_MARKER);
            return true;
        },
        logError: (error) => {
            logged.push(error);
        },
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;

async function postJson(path, body) {
    const res = await fetch(`${base()}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    return { res, text, body: text ? JSON.parse(text) : null };
}

/** The reply must carry only the generic message and none of the internals. */
function assertSanitized500({ res, text, body }) {
    assert.equal(res.status, 500);
    // Issue #688: the generic 500 now also carries its stable code next to the
    // neutral text, and nothing else.
    assert.deepEqual(Object.keys(body), ["error", "code"], "the 500 body must hold nothing but the generic error and its code");
    assert.equal(body.code, "internal-error");
    assert.match(body.error, GENERIC_PATTERN);
    assert.ok(!text.includes(LEAK_MARKER), "raw internal message leaked to the client");
    assertNoPathLeak(text, "the error body", [home]);
    assert.doesNotMatch(text, /node:internal|\.mjs:\d+|\\n\s*at\s/, "a stack trace leaked to the client");
    assert.doesNotMatch(text, /ENOENT|RangeError|TypeError/, "an error class or errno leaked to the client");
}

// --- unexpected errors: generic 500, detail only in the extension channel ----

test("GET /catalog with an unexpected internal failure replies 500 without paths", async () => {
    logged.length = 0;
    catalogFail = true;
    try {
        const res = await fetch(`${base()}catalog`);
        const text = await res.text();
        assertSanitized500({ res, text, body: JSON.parse(text) });
        assert.equal(logged.length, 1, "the detail must reach the extension log channel exactly once");
        assert.ok(logged[0] instanceof TypeError);
        assert.equal(logged[0].message, LEAK_MARKER, "the log receives the raw message and stack owner");
    } finally {
        catalogFail = false;
    }
});

test("GET / (canvas html) with an unexpected internal failure replies 500, not a crash", async () => {
    // Before #108 this rejected the request listener as an unhandled promise
    // rejection; the loopback server must survive and answer a sanitized 500.
    logged.length = 0;
    catalogFail = true;
    try {
        const res = await fetch(`${base()}`);
        const text = await res.text();
        assertSanitized500({ res, text, body: JSON.parse(text) });
        assert.equal(logged.length, 1);
        // The server stays usable after the failure.
        catalogFail = false;
        const ok = await fetch(`${base()}routing`);
        assert.equal(ok.status, 200);
    } finally {
        catalogFail = false;
    }
});

test("POST /routing with an unexpected applySubagentSettings failure degrades to a sanitized 200", async () => {
    // Issue #120: routing.json already changed, so a post-persist failure must not
    // answer 500 (that left the canvas on a stale revision). It replies 200 with
    // the new revision + a curated warning; the raw error still reaches only the
    // extension log, and the body must leak nothing (#108 sanitization preserved).
    logged.length = 0;
    settingsFail = true;
    try {
        const out = await postJson("routing", { roles: { plan: { model: "custom/plan", effort: "high" } } });
        assert.equal(out.res.status, 200, "a post-persist failure no longer answers 500");
        assert.ok(out.body.revision, "the response carries the fresh revision");
        assert.equal(out.body.applied, false, "apply is reported as not applied");
        assert.ok(typeof out.body.warning === "string" && out.body.warning.length > 0);
        assert.ok(!out.text.includes(LEAK_MARKER), "raw internal message leaked to the client");
        assertNoPathLeak(out.text, "the degraded body", [home]);
        assert.doesNotMatch(out.text, /node:internal|\.mjs:\d+|\\n\s*at\s/, "a stack trace leaked to the client");
        assert.doesNotMatch(out.text, /ENOENT|RangeError|TypeError/, "an error class or errno leaked to the client");
        // The full detail still reaches only the extension channel.
        assert.equal(logged.length, 1);
        assert.ok(logged[0] instanceof RangeError);
        // The degraded event is recorded in the diagnostics the UI reads.
        const diag = await (await fetch(`${base()}catalog`)).json();
        assert.ok(Array.isArray(diag.diagnostics.degraded) && diag.diagnostics.degraded.length >= 1);
        const last = diag.diagnostics.degraded.at(-1);
        assert.equal(last.step, "applySubagentSettings");
        assert.equal(last.endpoint, "/routing");
        assert.ok(!JSON.stringify(diag).includes(LEAK_MARKER), "diagnostics must not leak internals");
    } finally {
        settingsFail = false;
    }
});

test("POST /routers/apply with an unexpected catalog failure replies 500 without internals", async () => {
    // The router must exist on disk for the handler to reach fetchCatalog.
    await routing.saveRouter({
        version: 1,
        name: "leaky-lane",
        switching: "manual",
        routes: [{ name: "plan", models: ["custom/plan"] }],
    });
    logged.length = 0;
    catalogFail = true;
    try {
        const out = await postJson("routers/apply", { name: "leaky-lane" });
        assertSanitized500(out);
        assert.equal(logged.length, 1);
    } finally {
        catalogFail = false;
        await routing.deleteRouter("leaky-lane").catch(() => {});
    }
});

// --- expected errors: closed-set messages kept, statuses unchanged -----------

test("POST /routing with an invalid JSON body keeps its controlled 400 message", async () => {
    const res = await fetch(`${base()}routing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
        body: "{no-json",
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.error, "request body is not valid JSON");
});

test("POST /undo without a backup keeps its human-readable 400 message", async () => {
    await rm(routing.ROUTING_BAK_FILE, { force: true });
    const { res, body } = await postJson("undo");
    assert.equal(res.status, 400);
    assert.equal(body.error, "No hay una versión anterior que deshacer.");
});

test("POST /routers/save keeps the curated router validation message", async () => {
    const { res, body } = await postJson("routers/save", { name: "NOPE", routes: [] });
    assert.equal(res.status, 400);
    assert.match(body.error, /^Nombre de router inválido/);
});

test("POST /routing with a stale baseRevision keeps its controlled 412", async () => {
    const { res, body } = await postJson("routing", {
        roles: { plan: { model: "custom/flash" } },
        baseRevision: "deadbeefdeadbeef",
    });
    assert.equal(res.status, 412);
    assert.equal(body.conflict, true);
    // Issue #537: cross-process detection is reliable now (withRoutingLock);
    // the message must not claim it is best-effort anymore.
    // Issue #688: neutral wire text, localized by the canvas via the code.
    assert.equal(body.code, "revision-conflict");
    assert.equal(body.error, "Another write saved changes before you; reload and retry.");
});

test("POST /routers/save with a stale baseRevision keeps its controlled 412 (issue #703)", async () => {
    // Derive a guaranteed-mismatched fingerprint from the live routers revision.
    const current = await (await fetch(`${base()}routers`, {
        headers: { "X-Router-Token": entry.token },
    })).json();
    assert.equal(typeof current.revision, "string");
    const flipped = current.revision.split("").map((c) => (c === "0" ? "1" : "0")).join("");
    assert.notEqual(flipped, current.revision, "the derived fingerprint must differ from the live one");
    const { res, body } = await postJson("routers/save", {
        version: 1,
        name: "sanitization-lane",
        switching: "manual",
        routes: [{ name: "cheap", models: ["custom/flash"] }],
        baseRevision: flipped,
    });
    assert.equal(res.status, 412);
    assert.equal(body.conflict, true);
    // Issue #703: the /routers/* 412 ships the fixed neutral wire text + the
    // stable code — never the persistence layer's raw message, and no Spanish.
    assert.equal(body.code, "revision-conflict");
    assert.equal(body.error, "Another write saved changes before you; reload and retry.");
    assert.doesNotMatch(body.error, /[áéíóúñ¿¡]/);
    assert.ok(Array.isArray(body.routers), "the 412 carries the current routers list");
});

test("POST /routers/apply for an unknown router keeps its controlled 400", async () => {
    const { res, body } = await postJson("routers/apply", { name: "inexistent" });
    assert.equal(res.status, 400);
    // Issue #688: neutral wire text + stable code; the canvas localizes it.
    assert.equal(body.code, "router-not-found");
    assert.equal(body.error, "The router «inexistent» does not exist.");
});

test("POST /routers/apply never echoes an invalid router name (issue #690)", async () => {
    // Injected payloads that fail isSafeRouterName (markup, control chars,
    // oversized) must never flow into the response; the reply stays a curated
    // 400 with the stable code and a generic message instead.
    const payloads = [
        "<script>alert(1)</script>",
        "evil\u0000name\u001b[2J",
        "x".repeat(500),
        "../../etc/passwd",
    ];
    for (const name of payloads) {
        const { res, text, body } = await postJson("routers/apply", { name });
        assert.equal(res.status, 400, `status kept for ${JSON.stringify(name.slice(0, 20))}`);
        assert.equal(body.code, "router-not-found", `stable code kept for ${JSON.stringify(name.slice(0, 20))}`);
        assert.equal(body.error, "No existe el router.");
        assert.ok(!text.includes(name.slice(0, 100)), "raw injected input leaked to the response");
        for (const leaked of ["<script>", "\u0000", "\u001b", "\\u0000", "\\u001b"]) {
            assert.ok(!text.includes(leaked), `control characters or markup leaked: ${JSON.stringify(leaked)}`);
        }
    }
});

test("guards outside the error pipeline are untouched (403 token, 404 route)", async () => {
    const noToken = await fetch(`${base()}routing`, { method: "POST", body: "{}" });
    assert.equal(noToken.status, 403);
    const notFound = await fetch(`${base()}definitely-not-a-route`);
    assert.equal(notFound.status, 404);
});

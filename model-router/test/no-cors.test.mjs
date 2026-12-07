// Issue #123: README.md declares "Sin CORS" — no page of another origin may
// read the loopback server's responses. Until now get-hardening.test.mjs only
// verified `Cache-Control: no-store`, so an accidental Access-Control-Allow-*
// header added to sendJson (or an OPTIONS handler that echoes Origin) would
// pass CI while silently breaking the documented no-CORS invariant.
//
// These guards assert the invariant holds for every response class the server
// can emit (200 JSON, HTML, SSE, 404, 403 Host-reject, 403 POST-token-reject,
// the /vendor cacheable exception) and that OPTIONS is NOT attended as a CORS
// preflight: it must not carry Access-Control-* headers and must not be a
// success (there is no CORS support to negotiate).
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { closeServer, removeTempDir } from "./suite-helpers.mjs";

// Same isolation as get-hardening.test.mjs: COPILOT_HOME before the import so
// routing.mjs resolves ARTIFACT_DIR to a throwaway directory.
const home = await mkdtemp(join(tmpdir(), "model-router-no-cors-"));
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

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({ providers: [], source: "fallback", fetchedAt: "2026-12-04T00:00:00.000Z" }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    await closeServer(entry);
    await removeTempDir(home);
});

const base = () => entry.url;

// Raw request that lets us set an arbitrary method + Origin (fetch cannot send
// some of these and normalizes headers) and returns the lowercased headers.
function raw({ method, path, headers = {} }) {
    return new Promise((resolve, reject) => {
        const { port } = new URL(base());
        const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        req.end();
    });
}

// The invariant: none of these Access-Control-* headers may ever appear.
const CORS_HEADERS = [
    "access-control-allow-origin",
    "access-control-allow-credentials",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "access-control-expose-headers",
    "access-control-max-age",
];

function assertNoCors(headers, label) {
    for (const name of CORS_HEADERS) {
        assert.equal(headers[name], undefined, `${label} must not emit ${name} (README: "Sin CORS")`);
    }
}

test("GET JSON endpoints emit no Access-Control-* headers", async () => {
    for (const path of ["routing", "defaults", "catalog", "data", "routers"]) {
        const res = await fetch(`${base()}${path}`);
        assert.equal(res.status, 200, `GET /${path} should be reachable`);
        assertNoCors(res.headers, `GET /${path}`);
    }
});

test("HTML canvas, SSE and /vendor emit no Access-Control-* headers", async () => {
    const html = await fetch(`${base()}`);
    assert.equal(html.status, 200);
    assertNoCors(html.headers, "GET /");

    const controller = new AbortController();
    // Issue #467: /events is token-gated via the Authorization header (the
    // fetch-based client can attach it; EventSource could not), so the SSE
    // response class under test is the authenticated one; the 403 refusal
    // shape is covered in the last test of this file.
    const sse = await fetch(`${base()}events`, {
        signal: controller.signal,
        headers: { Authorization: `Bearer ${entry.token}` },
    });
    assert.equal(sse.status, 200);
    assertNoCors(sse.headers, "GET /events");
    controller.abort();

    const vendor = await fetch(`${base()}vendor/three.core.min.js`);
    assert.equal(vendor.status, 200);
    assertNoCors(vendor.headers, "GET /vendor");
});

test("error responses (404 JSON, 403 Host-reject, 403 POST-token) emit no CORS headers", async () => {
    const notFound = await fetch(`${base()}definitely-not-a-route`);
    assert.equal(notFound.status, 404);
    assertNoCors(notFound.headers, "GET /unknown (404)");

    const badHost = await raw({ method: "GET", path: "/routing", headers: { Host: "evil.example" } });
    assert.equal(badHost.status, 403);
    assertNoCors(badHost.headers, "GET /routing with foreign Host (403)");

    const badPost = await fetch(`${base()}routing`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roles: { plan: { model: "evil/x" } } }),
    });
    assert.equal(badPost.status, 403);
    assertNoCors(badPost.headers, "POST /routing without token (403)");

    // Issue #197: the SSE token refusal is another 403 response class and must
    // stay CORS-silent like the rest.
    const badSse = await fetch(`${base()}events`);
    assert.equal(badSse.status, 403, "GET /events without the token is refused (#197)");
    assertNoCors(badSse.headers, "GET /events without token (403)");
});

test("a cross-origin GET with an Origin header is not granted CORS", async () => {
    // The realistic attack: a page on evil.example reads the loopback endpoint.
    // The browser sends Origin; a compliant no-CORS server never echoes it back.
    const res = await raw({
        method: "GET",
        path: "/routing",
        headers: { Origin: "https://evil.example" },
    });
    assert.equal(res.status, 200);
    assertNoCors(res.headers, "GET /routing with Origin: https://evil.example");
    // Guard against a naive reflector that copies the request Origin verbatim.
    assert.notEqual(res.headers["access-control-allow-origin"], "https://evil.example");
});

test("OPTIONS preflight is NOT attended as CORS (no Access-Control-*, not a success)", async () => {
    // There is no CORS support to negotiate, so a preflight must not be answered
    // with the usual 204/200 + Access-Control-Allow-* handshake.
    const res = await raw({
        method: "OPTIONS",
        path: "/routing",
        headers: {
            Origin: "https://evil.example",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "x-router-token,content-type",
        },
    });
    assertNoCors(res.headers, "OPTIONS /routing preflight");
    assert.ok(
        res.status !== 200 && res.status !== 204,
        `OPTIONS must not succeed as a CORS preflight (got ${res.status})`
    );
});

// Flow 1: GET /routing + GET /routers answer no-store with a revision.

import assert from "node:assert/strict";

export async function run({ harness }) {
    const { get, check, report } = harness;
    report(
        "1/15 GET /routing + /routers answer no-store with a revision",
        await check("flow 1", async () => {
            for (const path of ["routing", "routers"]) {
                const out = await get(path);
                assert.equal(out.res.status, 200, `GET /${path} status`);
                assert.equal(out.res.headers.get("cache-control"), "no-store", `GET /${path} no-store`);
                assert.equal(typeof out.json.revision, "string", `GET /${path} revision`);
                assert.ok(out.json.revision.length > 0, `GET /${path} revision is not empty`);
            }
        })
    );
}

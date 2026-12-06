// Catalog domain: flow 10 — GET /catalog is partitioned by provider so the
// renderer can filter to a single manufacturer without leaks (issue #264).
// Issue #430 split.

import assert from "node:assert/strict";

export async function run(ctx) {
    const { harness } = ctx;
    const { get, check, report } = harness;
    const { token } = ctx;

    // ---- flow 10: catálogo filtrado por proveedor (issue #264) ------------------
    //
    // The renderer narrows the whole UI to one manufacturer (client-core providerOf +
    // activeModels). That filter is a pure function of the served catalog, so the
    // e2e-level contract is: GET /catalog must return providers that are cleanly
    // partitioned by provider id, so that filtering to one provider yields exactly
    // that provider's models and no one else's. This flow pins that partition over
    // HTTP against a two-provider stub.
    report(
        "10/11 GET /catalog se puede filtrar por proveedor sin fugas entre proveedores",
        await check("flow 10", async () => {
            const out = await get("catalog");
            assert.equal(out.res.status, 200, `GET /catalog: ${out.res.status}`);
            const providers = out.json.catalog.providers;
            assert.ok(Array.isArray(providers) && providers.length >= 2, `expected 2+ providers to filter, got ${providers?.length}`);

            // The provider filter the renderer applies: a BYOK model belongs to the
            // provider equal to the "<provider>/" prefix of its id (client-core).
            const providerOf = (model) => {
                const slash = String(model.id).indexOf("/");
                return slash > 0 ? model.id.slice(0, slash) : "copilot";
            };
            for (const provider of providers) {
                const forProvider = providers
                    .flatMap((p) => p.models)
                    .filter((model) => providerOf(model) === provider.id);
                assert.equal(forProvider.length, provider.models.length, `filtering to «${provider.id}» returned the exact partition`);
                assert.ok(forProvider.every((m) => providerOf(m) === provider.id), "no model leaked from another provider");
            }

            // Concretely: selecting the custom provider must exclude the other's model.
            const customOnly = providers.flatMap((p) => p.models).filter((m) => providerOf(m) === "custom");
            assert.ok(customOnly.some((m) => m.id === "custom/plan"), "custom models survive the filter");
            assert.ok(!customOnly.some((m) => m.id === "other/big"), "the other provider's model is filtered out");
            assert.ok(!out.text.includes(token), "no token in the catalog payload");
        })
    );
}

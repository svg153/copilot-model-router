// Issue #791: coherence between the bulk-import payload cap and the generic
// HTTP body limit. Over HTTP, readBody rejects bodies above MAX_BODY_BYTES
// (256 KiB) before the bulk module ever runs, so the 2 MiB bulk cap only binds
// direct module invocations. The intentional invariant is:
//   DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES >= MAX_BODY_BYTES
// If a future change lowers one below the other, the bulk cap either becomes
// dead code over HTTP or the HTTP layer becomes the weaker guard than the
// module — this test fails CI so the relationship stays documented and real.
import assert from "node:assert/strict";
import test from "node:test";

test("bulk payload cap stays >= MAX_BODY_BYTES (issue #791)", async () => {
    const { MAX_BODY_BYTES } = await import("../server/http.mjs");
    const { DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES } = await import("../server/profiles.mjs");
    assert.ok(
        DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES >= MAX_BODY_BYTES,
        `DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES (${DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES}) must stay >= MAX_BODY_BYTES (${MAX_BODY_BYTES}); see server/profiles.mjs note`
    );
});

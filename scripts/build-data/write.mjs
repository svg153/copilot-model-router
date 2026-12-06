// Writing step: assemble the payload and write snapshot, manifest and pin (issue #446).
//
// Mirrors the write half of the original scripts/build-data.mjs main(): builds
// the meta block from the provenance constants, applies the no-op-refresh
// timestamp guard to both documents, hashes the generated snapshot plus every
// vendored file for the integrity manifest, and records the manifest's own
// SHA-256 in the pin file (issue #277). Byte-identical output is guaranteed
// when nothing substantive changed: only generatedAt moves, and even that is
// preserved when the previous document carries the same hashes.

import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { preservePreviousTimestamp } from "../timestamps.mjs";
import { SOURCE_URLS, SOURCE_LICENSES } from "./constants.mjs";
import { OUT_FILE, REPO_ROOT, sha256, DOWNLOADS, manifestKey, log } from "./context.mjs";

/**
 * Write snapshot + manifest + pin from the merged data.
 * @param {{ models: object, aliases: object, benchmarksFetched: string[] }} input
 */
export async function writeOutputs({ models, aliases, benchmarksFetched }) {
    const all = Object.values(models);
    const counts = {
        models: all.length,
        withVendor: all.filter((model) => model.vendor).length,
        withCost: all.filter((model) => model.cost).length,
        withBenchmarks: all.filter((model) => model.bench).length,
        withSpeed: all.filter((model) => model.speed?.outputTps).length,
    };

    const payload = {
        meta: {
            schema: 1,
            generatedAt: new Date().toISOString(),
            sources: Object.entries(SOURCE_URLS).map(([id, url]) => ({ id, url })),
            licenses: Object.fromEntries(
                Object.entries(SOURCE_LICENSES).map(([id, info]) => [id, { ...info, url: SOURCE_URLS[id] }]),
            ),
            notice:
                "Numeric facts only, reproduced with attribution. No source code, prose, table layout or " +
                "creative arrangement is copied, and no upstream file is redistributed. Each source keeps " +
                "all of its rights; see meta.licenses. This file is a derived compilation with its own " +
                "structure, built by scripts/build-data.mjs.",
            tables: benchmarksFetched,
            counts,
        },
        models,
        aliases,
    };

    await mkdir(dirname(OUT_FILE), { recursive: true });

    // Keep the file byte-identical when only the timestamp moved, so the
    // scheduled workflow does not commit an empty refresh every week.
    try {
        const previous = JSON.parse(await readFile(OUT_FILE, "utf8"));
        if (preservePreviousTimestamp(payload, previous, ["meta", "generatedAt"])) {
            log("  no upstream change; keeping the previous timestamp");
        }
    } catch {
        // No previous snapshot, or it is unreadable: write a fresh one.
    }

    const json = JSON.stringify(payload);
    await writeFile(OUT_FILE, json + "\n", "utf8");

    // Integrity manifest: SHA-256 of the generated snapshot, of every vendored
    // third-party file shipped in the repo, and of every payload downloaded
    // from upstream this run. Verify later with: node scripts/build-data.mjs --verify
    const artifacts = {
        [manifestKey(OUT_FILE)]: { sha256: sha256(json + "\n"), bytes: Buffer.byteLength(json + "\n") },
    };
    const vendorDir = join(REPO_ROOT, "model-router", "vendor");
    for (const name of (await readdir(vendorDir)).filter((n) => n.endsWith(".js")).sort()) {
        const file = join(vendorDir, name);
        const buf = await readFile(file);
        artifacts[manifestKey(file)] = { sha256: sha256(buf), bytes: buf.length };
    }
    const manifest = {
        schema: 1,
        generatedAt: new Date().toISOString(),
        algorithm: "sha256",
        artifacts,
        sources: Object.fromEntries([...DOWNLOADS].map(([url, digest]) => [url, { sha256: digest }])),
    };
    const manifestFile = join(dirname(OUT_FILE), "manifest.json");
    // Same rule as the snapshot: when nothing substantive changed, keep the
    // previous manifest timestamp so an unchanged build writes zero bytes of
    // diff and the refresh workflow has nothing to open a PR for.
    try {
        const previousManifest = JSON.parse(await readFile(manifestFile, "utf8"));
        if (preservePreviousTimestamp(manifest, previousManifest, ["generatedAt"])) {
            log("  no upstream change; keeping the previous manifest timestamp");
        }
    } catch {
        // No manifest, or it is unreadable: write a fresh one.
    }
    const manifestText = JSON.stringify(manifest, null, 2) + "\n";
    await writeFile(manifestFile, manifestText, "utf8");

    // Issue #277: break the snapshot+manifest TOFU pair. #218 verifies the served
    // snapshot against the SHA the manifest declares, but that manifest is fetched
    // over the SAME mutable main channel, so a bad push that controls main can
    // rewrite both sides of the check. The fix is a pinned reference that does not
    // travel over the mutable channel: here we record the manifest's own SHA-256 in
    // a separate reviewed file that ships inside the extension package. At runtime
    // the fetched manifest must hash to this value before its snapshot digest is
    // trusted (see enrichment.mjs fetchVerifiedSnapshot). A legitimate refresh
    // regenerates the manifest AND this pin together in the same reviewed PR, so the
    // pin is deterministic from the manifest bytes and carries no timestamp of its
    // own — an unchanged build writes zero bytes of diff, exactly like the manifest.
    const pinFile = join(dirname(OUT_FILE), "manifest.pin.json");
    const pin = {
        schema: 1,
        algorithm: "sha256",
        target: manifestKey(manifestFile),
        sha256: sha256(manifestText),
    };
    await writeFile(pinFile, JSON.stringify(pin, null, 2) + "\n", "utf8");

    log("");
    log(`Wrote ${OUT_FILE}`);
    log(`  manifest: ${manifestFile} (${Object.keys(artifacts).length} artifacts, ${DOWNLOADS.size} downloads)`);
    log(`  manifest pin: ${pinFile} (${pin.sha256.slice(0, 12)}…)`);
    log(`  ${counts.models} models · ${counts.withVendor} vendor · ${counts.withCost} cost · ${counts.withBenchmarks} benchmarks · ${counts.withSpeed} speed`);
    log(`  ${(json.length / 1024).toFixed(0)} KB`);
}

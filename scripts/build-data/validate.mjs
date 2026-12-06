// Validation step: `--verify` mode (issue #446 split).
//
// Reads the committed manifest next to OUT_FILE and re-hashes every artifact
// it lists, then checks the manifest pin (issue #277) against the manifest
// bytes. Exits 0 when everything matches, 1 on any mismatch, 2 when the
// manifest or pin file cannot be read. Called by the orchestrator only when
// build-data.mjs runs as the entry point with --verify.

import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { REPO_ROOT, OUT_FILE, sha256, log } from "./context.mjs";
import { isWithinDir } from "../lib/path-contained.mjs";

export async function verifyManifest() {
    const manifestFile = join(dirname(OUT_FILE), "manifest.json");
    let manifest;
    try {
        manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    } catch {
        log(`FAIL cannot read manifest at ${manifestFile}`);
        process.exit(2);
    }
    let bad = 0;
    for (const [key, info] of Object.entries(manifest.artifacts)) {
        // Manifest keys are untrusted input (the manifest ships over the same
        // mutable channel as the snapshot): a key must not name a path outside
        // the repo root, or --verify would hash arbitrary files off-disk.
        const file = isAbsolute(key) ? key : join(REPO_ROOT, key);
        if (!isWithinDir(REPO_ROOT, file)) {
            bad++;
            log(`  FAIL ${key} (resolves outside the repo root; not read)`);
            continue;
        }
        let digest = null;
        try {
            digest = sha256(await readFile(file));
        } catch {
            // missing file counts as a failure below
        }
        const ok = digest === info.sha256;
        if (!ok) bad++;
        log(`  ${ok ? "OK  " : "FAIL"} ${key}`);
    }
    log(bad ? `${bad} artifact(s) do not match the manifest.` : `All ${Object.keys(manifest.artifacts).length} artifacts match.`);

    // Issue #277: the manifest pin must agree with the manifest bytes, otherwise the
    // runtime would reject every legitimate fetch (or, worse, pin a stale digest).
    const pinFile = join(dirname(OUT_FILE), "manifest.pin.json");
    let pin = null;
    try {
        pin = JSON.parse(await readFile(pinFile, "utf8"));
    } catch {
        log(`FAIL cannot read manifest pin at ${pinFile}`);
        process.exit(2);
    }
    let manifestDigest = null;
    try {
        manifestDigest = sha256(await readFile(manifestFile));
    } catch {
        // unreadable manifest counts as a failure below
    }
    const pinOk = manifestDigest !== null && manifestDigest === pin?.sha256;
    if (!pinOk) bad++;
    log(`  ${pinOk ? "OK  " : "FAIL"} manifest pin ${pin?.sha256 ?? "(none)"} vs ${manifestDigest ?? "(unreadable)"}`);

    process.exit(bad ? 1 : 0);
}

// Router-file reads + content fingerprints (issue #200, extracted verbatim from
// routing-persistence.mjs).
//
// The pure "read the routers directory and hash it" primitives that load,
// revision, and the undo stack all build on. Depends only on paths, so it stays a
// low leaf in the persistence DAG.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { detectedCatalog, modelsFromCatalog, normalizeRouterDoc, parseRouting } from "../routing-core.mjs";
import { ROUTERS_DIR } from "./paths.mjs";

/**
 * Reads every *.json in a directory into { filename: content }, skipping unreadable files.
 *
 * @param {string} dir
 * @returns {Promise<import("../routing/types.mjs").RouterFiles>}
 */
export async function readRouterFiles(dir) {
    /** @type {import("../routing/types.mjs").RouterFiles} */
    const out = {};
    let entries;
    try {
        entries = await readdir(dir);
    } catch {
        return out;
    }
    for (const file of entries.filter((entry) => entry.endsWith(".json")).sort()) {
        try {
            out[file] = await readFile(join(dir, file), "utf8");
        } catch {
            /* unreadable file: skipped, the tab keeps working with the rest */
        }
    }
    return out;
}

/**
 * Valid router definitions ordered by explicit priority (issue #746), with
 * routers that carry no priority keeping the filename order after every
 * prioritized router. Structurally invalid files are skipped rather than
 * breaking the whole tab; model ids are kept as written (strictModels off) so
 * catalog drift cannot hide a router the user saved.
 *
 * @returns {Promise<import("../routing/types.mjs").RouterDoc[]>}
 */
export async function loadRouters() {
    const catalog = await detectedCatalog();
    const models = modelsFromCatalog(catalog);
    const out = [];
    for (const raw of Object.values(await readRouterFiles(ROUTERS_DIR))) {
        try {
            out.push(normalizeRouterDoc(parseRouting(raw), models, { strictModels: false }));
        } catch {
            /* broken router file: skipped */
        }
    }
    // Issue #746: the routers tab persists the reorder buttons as an explicit
    // `priority` on each router document, so the list order round-trips
    // through save → reload instead of being re-derived from filenames.
    out.sort((a, b) => {
        const pa = Number.isSafeInteger(a.priority) ? a.priority : Number.MAX_SAFE_INTEGER;
        const pb = Number.isSafeInteger(b.priority) ? b.priority : Number.MAX_SAFE_INTEGER;
        if (pa !== pb) return pa - pb;
        return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
    });
    return out;
}

/**
 * Content fingerprint of a set of router files (sorted filename + content).
 *
 * @param {import("../routing/types.mjs").RouterFiles} files
 * @returns {string} a 16-hex fingerprint, or "absent" for an empty set.
 */
export function fingerprintFiles(files) {
    const names = Object.keys(files);
    if (!names.length) return "absent";
    const hash = createHash("sha256");
    for (const name of names) {
        hash.update(name);
        hash.update(files[name]);
    }
    return hash.digest("hex").slice(0, 16);
}

/**
 * Content fingerprint of the whole routers directory (sorted filename +
 * content), so one revision covers every router the way routingRevision
 * covers routing.json. "absent" is the normal first-run state.
 *
 * @returns {Promise<string>}
 */
export async function routersRevision() {
    return fingerprintFiles(await readRouterFiles(ROUTERS_DIR));
}

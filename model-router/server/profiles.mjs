// Routing profile export/import (issue #642).
//
// Export: produces a portable JSON document containing the current routing
// config and all router definitions, sanitized to never include secrets.
// Import: validates the profile schema, applies routing under the cross-process
// lock (412 on revision conflict), and writes each router with a single undo
// snapshot so the whole import is revertable in one undo step.
//
// Issue #663: the import touches two stores (routing.json + routers/*.json).
// Both phases run behind integrity validation and a pre-import snapshot, so a
// failure in the second phase rolls the first one back instead of leaving a
// partitioned state behind.
// Issue #687: the snapshot, both write phases, and the rollback all run inside
// one withRoutingLock critical section, so a concurrent writer cannot interleave
// between a failed import and its rollback.

import { mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";

import {
    ClientError,
    assertValidModelPins,
    normalizeRouterDoc,
    ROUTING_FILE,
    loadRouting,
    loadRouters,
    writeRoutingDocument,
    routingRevision,
    routersUndoDepth,
    withRoutingLock,
} from "../routing.mjs";
import { detectedCatalog } from "../routing/defaults.mjs";
import { modelsFromCatalog } from "../routing/catalog.mjs";
import { snapshotRouters } from "../persistence/undo-commands.mjs";
import { readRouterFiles } from "../persistence/router-files.mjs";
import { withRoutersLock } from "../persistence/routers-lock.mjs";
import { writeAtomic } from "../persistence/atomic-write.mjs";
import { ROUTERS_DIR } from "../persistence/paths.mjs";

const PROFILE_FORMAT = "copilot-model-router-profile";
const PROFILE_VERSION = 1;

// Keys that must never appear in an exported profile (case-insensitive match).
const SECRET_KEY_RE = /(token|secret|passw(or)?d|api[_-]?key|authorization|credential)/i;

/**
 * Recursively strips any object key matching the secret pattern.
 * Arrays are mapped element-wise; primitives pass through unchanged.
 *
 * @param {any} value
 * @returns {any} sanitized copy
 */
export function sanitizeProfileValue(value) {
    if (Array.isArray(value)) return value.map(sanitizeProfileValue);
    if (value && typeof value === "object") {
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (SECRET_KEY_RE.test(key)) continue;
            out[key] = sanitizeProfileValue(val);
        }
        return out;
    }
    return value;
}

/**
 * Exports the current routing + routers state as a portable, secret-free profile.
 *
 * @returns {Promise<object>} the profile document
 */
export async function exportRoutingProfile() {
    const [routing, routers] = await Promise.all([loadRouting(), loadRouters()]);
    return sanitizeProfileValue({
        format: PROFILE_FORMAT,
        version: PROFILE_VERSION,
        exportedAt: new Date().toISOString(),
        routing,
        routers,
    });
}

/**
 * Imports a routing profile: validates schema and pins, writes routing.json
 * under the cross-process lock (with optimistic concurrency via baseRevision),
 * and writes each router file after a single undo snapshot. Issue #663: a
 * failure in the router phase rolls routing.json back from a pre-import
 * snapshot, so the import never leaves the two stores partitioned. Issue #687:
 * the snapshot, both write phases, and the rollback all run inside one
 * withRoutingLock critical section, so no concurrent writer can interleave with
 * the rollback.
 *
 * @param {any} profile - the profile document (must have format, version, routing, routers);
 *   validated field-by-field below, so it stays `any` for the property accesses.
 * @param {{ baseRevision?: string }} [options] - optional routing revision for 412 conflict detection.
 * @returns {Promise<object>} { routing, revision, routers, undos }
 */
export async function importRoutingProfile(profile, { baseRevision } = {}) {
    // --- Schema validation (before any write) ---
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
        throw new ClientError("El perfil importado debe ser un objeto JSON con los campos format, version, routing y routers.", "invalid-profile");
    }
    if (profile.format !== PROFILE_FORMAT) {
        throw new ClientError(`Formato de perfil no reconocido: se espera "${PROFILE_FORMAT}".`, "profile-bad-format");
    }
    if (profile.version !== PROFILE_VERSION) {
        // Issue #705: never echo the raw version value back — a malicious
        // string or control-character payload would bounce verbatim through
        // the response. Whitelist: positive integer only (matches the export
        // shape); anything else becomes a neutral placeholder.
        const got = Number.isInteger(profile.version) && profile.version >= 1 ? profile.version : "invalid";
        throw new ClientError(`Versión de perfil no compatible: se espera version ${PROFILE_VERSION}, got ${got}.`, "profile-bad-version");
    }
    if (!profile.routing || typeof profile.routing !== "object" || Array.isArray(profile.routing)) {
        throw new ClientError("El perfil no incluye un objeto routing válido.", "profile-missing-routing");
    }
    if (!Array.isArray(profile.routers)) {
        throw new ClientError("El perfil debe incluir un array routers (aunque esté vacío).", "profile-missing-routers");
    }

    // --- Pin validation against live catalog ---
    const models = modelsFromCatalog(await detectedCatalog());
    assertValidModelPins(profile.routing, models);

    // --- Router document validation ---
    const routerDocs = profile.routers.map((doc) => normalizeRouterDoc(doc, models));

    // --- Apply under lock with optimistic concurrency (issue #687) ---
    // The snapshot, the routing write, the router writes, and the rollback on
    // failure all run inside ONE withRoutingLock critical section: a concurrent
    // writer cannot interleave between the failed import and the rollback, so
    // the undo can never clobber another writer's committed changes. Lock
    // order is routing → routers, the same order every other path uses; no code
    // acquires the routing lock inside the routers lock, so no deadlock.
    let routingResult;
    await withRoutingLock(async () => {
        // Snapshot the prior state for rollback (issue #663). Taken before the
        // first write so a failure in the router phase can restore both stores
        // to their exact pre-import bytes. A missing routing.json maps to null
        // (restored by removing the file on rollback).
        const routingSnapshot = await readFile(ROUTING_FILE, "utf8").catch(() => null);
        const preRouterFiles = await readRouterFiles(ROUTERS_DIR);

        if (typeof baseRevision === "string" && baseRevision) {
            const current = await routingRevision();
            if (current !== baseRevision) {
                // The conflict payload rides on the error as extra fields; the
                // cast declares the widened shape for checkJs (same pattern as
                // the routers 412 in routing-persistence.mjs).
                const error = /** @type {import("../routing-core.mjs").ClientError & { status?: number; revision?: string; routing?: object }} */ (
                    new ClientError("Otra escritura guardó cambios en el enrutado antes que tú; recarga y reintenta.", "revision-conflict")
                );
                error.status = 412;
                error.revision = current;
                error.routing = await loadRouting();
                throw error;
            }
        }
        routingResult = await writeRoutingDocument(profile.routing);

        // --- Write routers under routers lock with a single undo snapshot ---
        // Issue #663: payloads are serialized and integrity-checked BEFORE any
        // router write; if the phase fails for any reason, the router files written
        // so far are restored/removed and routing.json is rolled back from the
        // snapshot, so the import is atomic across both stores. Issue #687: the
        // rollback runs while the routing lock is still held.
        const writtenRouters = [];
        try {
            await withRoutersLock(async () => {
                const payloads = routerDocs.map((router) => {
                    const json = `${JSON.stringify(router, null, 2)}\n`;
                    const reparsed = JSON.parse(json);
                    if (!reparsed || reparsed.name !== router.name) {
                        // Issue #688: stable code + neutral wire text so the canvas
                        // localizes via errorCodeDetail instead of leaking ES here.
                        throw new ClientError(`The router "${router.name}" document failed integrity validation; import cancelled.`, "profile-router-invalid");
                    }
                    return { name: router.name, file: join(ROUTERS_DIR, `${router.name}.json`), json };
                });
                await snapshotRouters("import");
                await mkdir(ROUTERS_DIR, { recursive: true });
                for (const payload of payloads) {
                    await writeAtomic(payload.file, payload.json);
                    writtenRouters.push(payload);
                }
            });
        } catch (err) {
            // Best-effort rollback: undo each router file written in this run, then
            // restore routing.json. Runs inside the routing lock (#687). The
            // original import error is always rethrown.
            for (const { name, file } of writtenRouters) {
                const previous = preRouterFiles[`${name}.json`];
                if (previous !== undefined) await writeAtomic(file, previous).catch(() => {});
                else await unlink(file).catch(() => {});
            }
            if (routingSnapshot !== null) await writeAtomic(ROUTING_FILE, routingSnapshot).catch(() => {});
            else await unlink(ROUTING_FILE).catch(() => {});
            throw err;
        }
    });

    return {
        routing: routingResult,
        revision: await routingRevision(),
        routers: await loadRouters(),
        undos: await routersUndoDepth(),
    };
}

// Routing profile export/import (issue #642).
//
// Export: produces a portable JSON document containing the current routing
// config and all router definitions, sanitized to never include secrets.
// Import: validates the profile schema, applies routing under the cross-process
// lock (412 on revision conflict), and writes each router with a single undo
// snapshot so the whole import is revertable in one undo step.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
    ClientError,
    assertValidModelPins,
    normalizeRouterDoc,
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
 * and writes each router file after a single undo snapshot.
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
        throw new ClientError(`Versión de perfil no compatible: se espera version ${PROFILE_VERSION}, got ${profile.version}.`, "profile-bad-version");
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

    // --- Apply routing under lock with optimistic concurrency ---
    let routingResult;
    await withRoutingLock(async () => {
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
    });

    // --- Write routers under routers lock with a single undo snapshot ---
    await withRoutersLock(async () => {
        await snapshotRouters("import");
        await mkdir(ROUTERS_DIR, { recursive: true });
        for (const router of routerDocs) {
            const json = `${JSON.stringify(router, null, 2)}\n`;
            await writeAtomic(join(ROUTERS_DIR, `${router.name}.json`), json);
        }
    });

    return {
        routing: routingResult,
        revision: await routingRevision(),
        routers: await loadRouters(),
        undos: await routersUndoDepth(),
    };
}

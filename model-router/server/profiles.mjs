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
    isSafeRouterName,
    normalizeRouterDoc,
    saveRouter,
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
import { hasPromptUnsafeContent } from "../routing/prompt-safety.mjs";
import { dropLevel, snapshotRouters } from "../persistence/undo-commands.mjs";
import { readLevels } from "../persistence/undo-stack.mjs";
import { readRouterFiles } from "../persistence/router-files.mjs";
import { withRoutersLock } from "../persistence/routers-lock.mjs";
import { writeAtomic } from "../persistence/atomic-write.mjs";
import { ROUTERS_DIR } from "../persistence/paths.mjs";
import { readEnv } from "../routing/env.mjs";

const PROFILE_FORMAT = "copilot-model-router-profile";
const PROFILE_VERSION = 1;

// Issue #736: single-router profile format. Distinct format string so a
// router profile handed to /routers/import (or vice versa) fails the format
// check instead of being misread.
const ROUTER_PROFILE_FORMAT = "copilot-model-router-router-profile";
const ROUTER_PROFILE_VERSION = 1;

// Issue #750: bulk-router profile format (several routers in one document).
// Also a distinct format string: a bulk document handed to /routers/import-router
// (or a single-router profile handed to /routers/import-bulk) fails the format
// check instead of being misread.
export const BULK_ROUTER_PROFILE_FORMAT = "copilot-model-router-bulk-router-profile";
const BULK_ROUTER_PROFILE_VERSION = 1;

// Issue #764: DoS caps for the bulk import. A giant envelope could otherwise
// burn memory/CPU on per-item validation before any write. Both are env-
// configurable (see routing/env.mjs) with safe defaults; invalid or
// non-positive values fall back to the default (no kill-switch: a DoS surface
// never disables its own guard).
//
// Issue #791: cap coherence. HTTP requests to /routers/import-bulk are already
// bounded upstream by MAX_BODY_BYTES (256 KiB, server/http.mjs readBody), so
// over HTTP the payload cap below can never trigger — the body is rejected
// before the bulk module runs. The 2 MiB bulk cap therefore applies to direct
// module invocations and bulk payloads that bypass the HTTP body limit.
// Invariant: DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES must stay >= MAX_BODY_BYTES
// (enforced by test/bulk-cap-coherence.test.mjs); do not lower one below the
// other without re-reading this note.
export const DEFAULT_BULK_IMPORT_MAX_ITEMS = 200;
export const DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

/** Positive-integer env parse with fallback (same pattern as resolveRateLimitPerMin). */
function resolvePositiveIntEnv(name, fallback) {
    const parsed = Number.parseInt(readEnv(name), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Issue #764: resolve the effective bulk-import caps. A positive numeric
 * options override (tests, future tuning) wins; otherwise the env vars
 * ROUTER_BULK_IMPORT_MAX_ITEMS / ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES are
 * parsed, falling back to the safe defaults.
 * @param {{ maxItems?: number, maxPayloadBytes?: number }} [options]
 */
export function resolveBulkImportCaps({ maxItems, maxPayloadBytes } = {}) {
    const items = typeof maxItems === "number" && Number.isFinite(maxItems) && maxItems > 0
        ? Math.floor(maxItems)
        : resolvePositiveIntEnv("ROUTER_BULK_IMPORT_MAX_ITEMS", DEFAULT_BULK_IMPORT_MAX_ITEMS);
    const bytes = typeof maxPayloadBytes === "number" && Number.isFinite(maxPayloadBytes) && maxPayloadBytes > 0
        ? Math.floor(maxPayloadBytes)
        : resolvePositiveIntEnv("ROUTER_BULK_IMPORT_MAX_PAYLOAD_BYTES", DEFAULT_BULK_IMPORT_MAX_PAYLOAD_BYTES);
    return { maxItems: items, maxPayloadBytes: bytes };
}

// Strict field whitelists (issue #736). Export picks only these keys, and
// import rejects any unknown key — which is also what makes an injected
// secret (token, api_key, …) a curated 400 instead of persisted data.
const ROUTER_PROFILE_TOP_KEYS = ["format", "version", "exportedAt", "router"];
// Issue #750: bulk profile top-level whitelist.
const BULK_ROUTER_PROFILE_TOP_KEYS = ["format", "version", "exportedAt", "routers"];
// Issue #763: "priority" joins the whitelist so the explicit router order (#746)
// survives the bulk export → import round-trip instead of being dropped on
// export and rejected on import.
const ROUTER_DOC_KEYS = ["version", "name", "displayName", "description", "switching", "routes", "priority"];
const ROUTER_ROUTE_KEYS = ["name", "models", "effort", "when", "guidance", "enforcement"];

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
    // Issue #710: resolve the catalog once, outside any lock, and reuse it
    // inside the withRoutingLock critical section instead of resolving again there.
    const catalog = await detectedCatalog();
    const models = modelsFromCatalog(catalog);
    assertValidModelPins(profile.routing, models);

    // --- Router document validation ---
    const routerDocs = profile.routers.map((doc) => normalizeRouterDoc(doc, models));
    // Issue #879: prompt-safety gate for every router, before any write —
    // a rejected import never partially applies (all-or-nothing).
    routerDocs.forEach((doc) => assertNoPromptUnsafe(doc, `El router «${doc.name}»`));
    // Issue #892: the activeRouter snapshot carried by profile.routing carries
    // the same free text (interpolated into <model-routing-policy> by
    // activeRouterLines) and must pass the same gate before any write.
    assertActiveRouterNoPromptUnsafe(profile.routing);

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
                error.routing = await loadRouting(catalog);
                throw error;
            }
        }
        routingResult = await writeRoutingDocument(profile.routing, catalog);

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

// ---------------------------------------------------------------------------
// Issue #736: single-router export/import ("perfiles de router").
// ---------------------------------------------------------------------------

/**
 * Picks the strict whitelist of a route object for the router profile.
 * Only known keys are copied; anything else (injected secrets included) is
 * dropped even before the sanitize pass.
 *
 * @param {any} route
 * @returns {any} the whitelisted copy
 */
function pickRouterRouteFields(route) {
    const out = { name: route.name, models: Array.isArray(route.models) ? [...route.models] : [] };
    if (route.effort !== undefined) out.effort = route.effort;
    if (typeof route.when === "string" && route.when) out.when = route.when;
    if (typeof route.guidance === "string" && route.guidance) out.guidance = route.guidance;
    if (route.enforcement !== undefined) out.enforcement = route.enforcement;
    return out;
}

/**
 * Picks the strict whitelist of a router document for the router profile.
 *
 * @param {any} router - a router document (already normalized by loadRouters)
 * @returns {any} the whitelisted copy
 */
function pickRouterProfileFields(router) {
    const out = {};
    if (router.version !== undefined) out.version = router.version;
    out.name = router.name;
    if (typeof router.displayName === "string" && router.displayName) out.displayName = router.displayName;
    if (typeof router.description === "string" && router.description) out.description = router.description;
    out.switching = router.switching === "auto" ? "auto" : "manual";
    out.routes = (Array.isArray(router.routes) ? router.routes : []).map(pickRouterRouteFields);
    // Issue #763: carry the explicit priority (#746) through the profile. The
    // same routing-core validation applies on import (safe integer >= 0).
    if (Number.isSafeInteger(router.priority) && router.priority >= 0) out.priority = router.priority;
    return out;
}

/**
 * Exports a single router as a portable, secret-free profile (issue #736).
 *
 * @param {string} rawName - the router name (validated with isSafeRouterName)
 * @returns {Promise<object>} the profile document
 */
export async function exportRouterProfile(rawName) {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!isSafeRouterName(name)) {
        throw new ClientError("Nombre de router inválido.", "invalid-router-name");
    }
    const router = (await loadRouters()).find((entry) => entry.name === name);
    if (!router) {
        throw new ClientError("Ese router no existe.", "router-not-found");
    }
    return sanitizeProfileValue({
        format: ROUTER_PROFILE_FORMAT,
        version: ROUTER_PROFILE_VERSION,
        exportedAt: new Date().toISOString(),
        router: pickRouterProfileFields(router),
    });
}

/**
 * Issue #879: prompt-safety gate at import time. The XPIA hardening of #856/
 * #865 neutralizes free-text when the prompt is interpolated, but an imported
 * profile should not silently persist text that can only survive thanks to
 * that runtime escape — the import is the trust boundary. Free-text fields
 * (displayName, description, route when/guidance) carrying control characters
 * or a forged <model-routing-policy> section delimiter are rejected with a
 * curated ClientError that never echoes the payload (issue #705 pattern).
 *
 * @param {any} doc - a normalized router document (or activeRouter object)
 * @param {string} label - static, already-validated label for the message
 */
function assertNoPromptUnsafe(doc, label) {
    /** @type {Array<[string, unknown]>} */
    const fields = [["displayName", doc.displayName], ["description", doc.description]];
    if (Array.isArray(doc.routes)) {
        doc.routes.forEach((route, index) => {
            if (route && typeof route === "object" && !Array.isArray(route)) {
                fields.push([`routes[${index}].when`, route.when]);
                fields.push([`routes[${index}].guidance`, route.guidance]);
            }
        });
    }
    assertPromptSafeFields(fields, label);
}

/**
 * Shared field loop of the prompt-safety gates (#879/#892): the message never
 * echoes the value (issue #705 pattern) — only the static field name.
 *
 * @param {Array<[string, unknown]>} fields - [field label, value] pairs
 * @param {string} label - static, already-validated label for the message
 */
function assertPromptSafeFields(fields, label) {
    for (const [field, value] of fields) {
        if (hasPromptUnsafeContent(value)) {
            throw new ClientError(
                `${label}: el campo "${field}" incluye texto libre inseguro para prompts (saltos de línea, caracteres de control o delimitadores de sección de política); corrígelo antes de importar.`,
                "profile-prompt-unsafe"
            );
        }
    }
}

/**
 * Issue #892: the whole-profile gate extended to profile.routing.activeRouter.
 * Issue #914: the object snapshot's `name` joins displayName/routes[]/
 * fallbackOrder in the gate — activeRouterLines interpolates it as the
 * fallback when displayName is missing, so it carries the same risk.
 * The activeRouter snapshot's free text (name, displayName, route
 * name/when/guidance, fallbackOrder ids) is interpolated into the
 * <model-routing-policy> section by activeRouterLines (routing/policy.mjs),
 * and sanitizePromptText only neutralizes it at runtime — the import is the
 * trust boundary. The label is static because the snapshot was never through
 * normalizeRouterDoc, so its name must never be echoed back (issue #705
 * pattern).
 *
 * @param {any} routing - profile.routing of the imported profile
 */
// Issue #916: exported so the routing.json import gate (server/routing-import.mjs)
// reuses this exact check instead of duplicating the field list.
export function assertActiveRouterNoPromptUnsafe(routing) {
    const active = routing.activeRouter;
    if (active === undefined || active === null) return;
    const label = "El enrutador activo del perfil";
    if (typeof active === "string") {
        // Legacy shape: activeRouter as a bare router name (issue #68 era).
        assertPromptSafeFields([["name", active]], label);
        return;
    }
    if (typeof active !== "object" || Array.isArray(active)) return;
    /** @type {Array<[string, unknown]>} */
    const fields = [["name", active.name], ["displayName", active.displayName]];
    if (Array.isArray(active.routes)) {
        active.routes.forEach((route, index) => {
            if (route && typeof route === "object" && !Array.isArray(route)) {
                fields.push([`routes[${index}].name`, route.name]);
                fields.push([`routes[${index}].when`, route.when]);
                fields.push([`routes[${index}].guidance`, route.guidance]);
            }
        });
    }
    if (Array.isArray(active.fallbackOrder)) {
        active.fallbackOrder.forEach((id, index) => fields.push([`fallbackOrder[${index}]`, id]));
    }
    assertPromptSafeFields(fields, label);
}

/**
 * Strict whitelist check of a router document (and of each of its routes) as
 * carried by a profile. Unknown keys anywhere are rejected — that is also what
 * turns an injected secret (token, api_key, …) into a curated 400 instead of
 * persisted data. Shared by the single-router import (#736) and the bulk
 * import (#750) so both validate each router identically.
 *
 * @param {any} doc - the router document from a profile
 */
function validateRouterProfileRouter(doc) {
    if (Object.keys(doc).some((key) => !ROUTER_DOC_KEYS.includes(key))) {
        throw new ClientError("El router del perfil incluye campos desconocidos.", "router-profile-unknown-fields");
    }
    if (Array.isArray(doc.routes)) {
        for (const route of doc.routes) {
            if (route && typeof route === "object" && !Array.isArray(route)
                && Object.keys(route).some((key) => !ROUTER_ROUTE_KEYS.includes(key))) {
                throw new ClientError("Las rutas del router incluyen campos desconocidos.", "router-profile-unknown-fields");
            }
        }
    }
}

/**
 * Imports a single-router profile with strict validation (issue #736):
 * unknown keys anywhere in the document are rejected (that is also what turns
 * an injected secret into a curated 400), the router document goes through
 * normalizeRouterDoc against the live catalog (bad pins → "pins-unconfirmed"),
 * and the write lands through saveRouter — one undo snapshot, 412 on a stale
 * baseRevision. routing.json is never touched.
 *
 * @param {any} profile - the profile document (format, version, exportedAt, router)
 * @param {{ baseRevision?: string }} [options] - optional routers revision for 412 conflict detection.
 * @returns {Promise<object>} { router, revision, undos }
 */
export async function importRouterProfile(profile, { baseRevision } = {}) {
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
        throw new ClientError("El perfil de router importado debe ser un objeto JSON.", "router-profile-invalid");
    }
    if (profile.format !== ROUTER_PROFILE_FORMAT) {
        throw new ClientError(`Formato de perfil no reconocido: se espera "${ROUTER_PROFILE_FORMAT}".`, "router-profile-bad-format");
    }
    if (profile.version !== ROUTER_PROFILE_VERSION) {
        // Issue #705 pattern: never echo the raw version value back — a
        // malicious string or control-character payload would bounce verbatim
        // through the response. Positive integer only; anything else becomes a
        // neutral placeholder.
        const got = Number.isInteger(profile.version) && profile.version >= 1 ? profile.version : "invalid";
        throw new ClientError(`Versión de perfil no compatible: se espera version ${ROUTER_PROFILE_VERSION}, got ${got}.`, "router-profile-bad-version");
    }
    // Top-level whitelist: exportedAt is informational, everything else is
    // structural; anything unknown (an injected "token" at top level included)
    // is rejected before anything is read further. "baseRevision" is the only
    // extra key allowed — the canvas merges it into the profile payload (same
    // contract as /routers/import).
    if (Object.keys(profile).some((key) => key !== "baseRevision" && !ROUTER_PROFILE_TOP_KEYS.includes(key))) {
        throw new ClientError("El perfil de router incluye campos desconocidos.", "router-profile-unknown-fields");
    }
    if (!profile.router || typeof profile.router !== "object" || Array.isArray(profile.router)) {
        throw new ClientError("El perfil no incluye un objeto router válido.", "router-profile-missing-router");
    }
    validateRouterProfileRouter(profile.router);
    // Pin validation against the live catalog: strict mode, so an id the
    // catalog cannot confirm is "pins-unconfirmed", never a silent write.
    const catalog = await detectedCatalog();
    const models = modelsFromCatalog(catalog);
    const routerDoc = normalizeRouterDoc(profile.router, models);
    // Issue #879: reject injectable free-text before the write (all-or-nothing).
    assertNoPromptUnsafe(routerDoc, `El router «${routerDoc.name}»`);
    // saveRouter re-validates under the routers lock and honors baseRevision
    // with the 412 conflict, so the import is revertible in one undo step.
    return saveRouter(routerDoc, { baseRevision });
}

/**
 * Exports several routers as one portable, secret-free bulk profile (issue #750).
 * Same whitelist as the single-router export: only known fields, never secrets.
 *
 * @param {string[]} rawNames - the router names to export (each validated)
 * @returns {Promise<object>} the bulk profile document
 */
export async function exportBulkRouterProfiles(rawNames) {
    if (!Array.isArray(rawNames) || rawNames.length === 0) {
        throw new ClientError("Selecciona al menos un router para exportar.", "bulk-router-profile-missing-routers");
    }
    const routers = await loadRouters();
    const selected = [];
    for (const rawName of rawNames) {
        const name = typeof rawName === "string" ? rawName.trim() : "";
        if (!isSafeRouterName(name)) {
            throw new ClientError("Nombre de router inválido.", "invalid-router-name");
        }
        const router = routers.find((entry) => entry.name === name);
        if (!router) {
            throw new ClientError("Ese router no existe.", "router-not-found");
        }
        selected.push(pickRouterProfileFields(router));
    }
    return sanitizeProfileValue({
        format: BULK_ROUTER_PROFILE_FORMAT,
        version: BULK_ROUTER_PROFILE_VERSION,
        exportedAt: new Date().toISOString(),
        routers: selected,
    });
}

/**
 * Imports a bulk profile of several routers with strict per-item validation
 * (issue #750):
 * - the envelope is validated exactly like the single-router profile (format,
 *   version never echoed, top-level whitelist with "baseRevision" allowed);
 * - EVERY router item is validated before anything is written (all-or-nothing
 *   on validation): unknown keys are rejected per item, and each pin is
 *   checked against the live catalog in strict mode ("pins-unconfirmed");
 * - a failed item never blocks reporting: the 400 carries `items` with the
 *   per-item index, safe name (only when it passes isSafeRouterName), machine
 *   code and error text — never raw user payloads;
 * - once every item validates, the routers are written sequentially through
 *   saveRouter (one undo snapshot each). baseRevision is honored on the first
 *   write, so a stale base still surfaces the 412 revision conflict;
 * - issue #760: a failed write in the middle of the loop rolls the run back —
 *   every router file already written is restored to its pre-import bytes (or
 *   removed) and the undo levels this run pushed are dropped, so no partial
 *   import survives. The failure propagates as a curated ClientError (the
 *   original one when it already is one, otherwise
 *   "bulk-router-profile-write-failed"), never a raw persistence error.
 * - issue #764: DoS caps — the item count and the serialized payload size are
 *   checked BEFORE per-item validation or any write, and a breach answers a
 *   curated ClientError ("bulk-router-profile-too-many-items" /
 *   "bulk-router-profile-payload-too-large") that never echoes the payload.
 *   The caps come from resolveBulkImportCaps (env-configurable, safe defaults).
 *
 * @param {any} profile - the bulk profile document (format, version, exportedAt, routers[])
 * @param {{ baseRevision?: string, maxItems?: number, maxPayloadBytes?: number }} [options] -
 *   optional routers revision for 412 conflict detection and optional cap overrides
 *   (issue #764: tests/tuning; the env vars win when omitted).
 * @returns {Promise<object>} { results, imported, revision, undos }
 */
export async function importBulkRouterProfiles(profile, { baseRevision, maxItems, maxPayloadBytes } = {}) {
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
        throw new ClientError("El perfil bulk de routers importado debe ser un objeto JSON.", "bulk-router-profile-invalid");
    }
    if (profile.format !== BULK_ROUTER_PROFILE_FORMAT) {
        throw new ClientError(`Formato de perfil no reconocido: se espera "${BULK_ROUTER_PROFILE_FORMAT}".`, "bulk-router-profile-bad-format");
    }
    if (profile.version !== BULK_ROUTER_PROFILE_VERSION) {
        // Issue #705 pattern: never echo the raw version value back.
        const got = Number.isInteger(profile.version) && profile.version >= 1 ? profile.version : "invalid";
        throw new ClientError(`Versión de perfil no compatible: se espera version ${BULK_ROUTER_PROFILE_VERSION}, got ${got}.`, "bulk-router-profile-bad-version");
    }
    if (Object.keys(profile).some((key) => key !== "baseRevision"
        && !BULK_ROUTER_PROFILE_TOP_KEYS.includes(key))) {
        throw new ClientError("El perfil bulk de routers incluye campos desconocidos.", "bulk-router-profile-unknown-fields");
    }
    if (!Array.isArray(profile.routers) || profile.routers.length === 0) {
        throw new ClientError("El perfil bulk no incluye ningún router.", "bulk-router-profile-missing-routers");
    }
    // Issue #764: DoS caps, enforced before per-item validation or any write —
    // a rejected envelope never echoes its content back.
    const caps = resolveBulkImportCaps({ maxItems, maxPayloadBytes });
    if (profile.routers.length > caps.maxItems) {
        throw new ClientError(
            `El perfil bulk supera el máximo de ${caps.maxItems} routers permitidos; la importación quedó cancelada.`,
            "bulk-router-profile-too-many-items",
        );
    }
    const payloadBytes = Buffer.byteLength(JSON.stringify(profile), "utf8");
    if (payloadBytes > caps.maxPayloadBytes) {
        throw new ClientError(
            `El perfil bulk supera el tamaño máximo permitido de ${caps.maxPayloadBytes} bytes; la importación quedó cancelada.`,
            "bulk-router-profile-payload-too-large",
        );
    }
    const catalog = await detectedCatalog();
    const models = modelsFromCatalog(catalog);
    const items = [];
    const validated = [];
    let invalid = false;
    profile.routers.forEach((entry, index) => {
        const doc = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : null;
        const name = doc && typeof doc.name === "string" ? doc.name.trim() : "";
        const safeName = isSafeRouterName(name) ? name : null;
        if (!doc) {
            invalid = true;
            items.push({ index, name: safeName, ok: false, code: "bulk-router-profile-invalid", error: "El router del perfil no es un objeto JSON válido." });
            return;
        }
        try {
            validateRouterProfileRouter(doc);
            const routerDoc = normalizeRouterDoc(doc, models);
            // Issue #879: prompt-safety per item; a ClientError here rides the
            // curated per-item error list and cancels the whole import.
            assertNoPromptUnsafe(routerDoc, `El router «${routerDoc.name}»`);
            validated.push({ name: routerDoc.name, routerDoc });
            items.push({ index, name: safeName, ok: true });
        } catch (err) {
            invalid = true;
            const code = err instanceof ClientError && err.code ? err.code : "router-profile-invalid";
            // Only echo text we generated ourselves (ClientError messages are
            // curated); anything else becomes a neutral placeholder.
            const error = err instanceof ClientError
                ? err.message
                : "El router del perfil no pasó la validación.";
            items.push({ index, name: safeName, ok: false, code, error });
        }
    });
    if (invalid) {
        throw new ClientError("Algunos routers del perfil bulk no pasaron la validación; la importación quedó cancelada.", "bulk-router-profile-invalid-items", items);
    }
    const results = [];
    let revision;
    let undos;
    // Issue #760: best-effort rollback of the sequential write phase, porting the
    // snapshot/rollback pattern of importRoutingProfile (#663/#687). Capture the
    // pre-import router files and the undo-stack depth before the first write, so
    // a failure on any item can restore every router written so far and drop the
    // undo levels this run pushed, instead of leaving a partial import behind.
    const preRouterFiles = await readRouterFiles(ROUTERS_DIR);
    const undoDepthBefore = (await readLevels()).length;
    const writtenNames = [];
    try {
        for (const [position, entry] of validated.entries()) {
            // baseRevision only gates the first write; later writes chain on the
            // revision the previous saveRouter returned.
            const saved = position === 0 ? await saveRouter(entry.routerDoc, { baseRevision }) : await saveRouter(entry.routerDoc);
            revision = saved.revision;
            undos = saved.undos;
            writtenNames.push(entry.name);
            results.push({ name: entry.name, ok: true });
        }
    } catch (err) {
        // Restore each router file written in this run to its pre-import bytes
        // (or remove it when it did not exist before), then drop the undo levels
        // pushed by this run so /routers/undo can never resurrect a partial
        // import. Best-effort: every step swallows its own error, and the
        // original failure is always propagated — curated ClientError only, so a
        // raw persistence error never reaches the wire as a 500.
        for (const name of writtenNames) {
            const file = join(ROUTERS_DIR, `${name}.json`);
            const previous = preRouterFiles[`${name}.json`];
            if (previous !== undefined) await writeAtomic(file, previous).catch(() => {});
            else await unlink(file).catch(() => {});
        }
        try {
            const levels = await readLevels();
            for (const level of levels.slice(undoDepthBefore)) {
                await dropLevel(level);
            }
        } catch { /* best-effort: the undo stack is only cleaned when readable */ }
        if (err instanceof ClientError) throw err;
        throw new ClientError(
            "La importación en lote falló al escribir uno de los routers; se restauró el estado anterior de los routers.",
            "bulk-router-profile-write-failed",
        );
    }
    return { results, imported: results.length, revision, undos };
}

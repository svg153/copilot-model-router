// Issue #916: routing.json import with dry-run preview and validation.
//
// Pure module — no HTTP, no disk writes. The route (server/routes/routing-import.mjs)
// owns persistence; everything here is deterministic so the preview can be computed
// and tested without touching routing.json:
//   1. parseRoutingImportInput  — accepts the posted body ({ document | routingText })
//      and returns the imported routing document. Oversized text and unparseable
//      JSON are curated ClientErrors, never echoes of the payload (issue #705).
//   2. validateRoutingImportDocument — strict whitelist over the RoutingConfig keys
//      (an injected secret key becomes a 400, like the #736/#750 profile gates),
//      catalog-confirmed model pins (assertValidModelPins, #388) and the
//      prompt-safety gate over activeRouter (#879/#892, reused from profiles.mjs).
//   3. buildRoutingImportPreview — field-level diff (current routing vs imported)
//      with secret-looking values redacted, so the dry-run can show what would
//      change without persisting anything.

import {
    ClientError,
    WORKFLOW_ROLES,
    assertValidModelPins,
} from "../routing.mjs";
import { modelsFromCatalog } from "../routing/catalog.mjs";
import { assertActiveRouterNoPromptUnsafe } from "./profiles.mjs";

// Same budget as the HTTP body cap (http.mjs MAX_BODY_BYTES): the routingText
// field travels inside the POST body, so this is a second, module-level fence
// for direct callers and keeps the two numbers from drifting apart silently.
export const MAX_IMPORT_TEXT_BYTES = 256 * 1024;

/** Top-level RoutingConfig keys (routing/types.mjs). Anything else is rejected. */
const DOCUMENT_KEYS = ["version", "providerLabels", "roles", "subagents", "activeRouter"];
const ROLE_PIN_KEYS = ["model", "effort", "fallback"];
const SUBAGENTS_KEYS = ["agents", "disabledSubagents", "maxConcurrency", "maxDepth"];
const SUBAGENT_PIN_KEYS = ["model", "effortLevel", "contextTier", "modelPolicy", "fallback"];
const ACTIVE_ROUTER_KEYS = ["name", "displayName", "switching", "routes", "priority", "fallbackOrder"];
const ACTIVE_ROUTER_ROUTE_KEYS = ["name", "models", "effort", "when", "guidance", "enforcement"];

/** Keys whose VALUES must never reach a response or log, even if a whitelist
 *  lets the key through (provider labels are free strings keyed by provider id). */
const SECRET_KEY_RE = /token|secret|password|passwd|api[-_]?key|credential/i;

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function rejectUnknownKeys(value, allowed, label) {
    if (!isPlainObject(value)) {
        throw new ClientError(`${label} debe ser un objeto.`, "routing-import-invalid");
    }
    const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
    if (unknown.length) {
        // The key names are the attacker's own strings; the message names them
        // because the user must fix the file, but values are never echoed.
        throw new ClientError(
            `${label} incluye campos desconocidos: ${unknown.join(", ")}.`,
            "routing-import-unknown-fields"
        );
    }
}

function assertStringArray(value, label) {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw new ClientError(`${label} debe ser una lista de ids.`, "routing-import-invalid");
    }
}

/**
 * Parses the POST body of /routing/import into a routing document.
 * Accepts `{ document: {...} }` (already-parsed JSON) or `{ routingText: "..." }`
 * (the raw file/paste the canvas textarea holds).
 *
 * @param {any} body - the parsed request body
 * @returns {Record<string, any>} the imported routing document
 * @throws {ClientError} routing-import-too-large / routing-import-bad-json / routing-import-invalid
 */
export function parseRoutingImportInput(body) {
    if (!isPlainObject(body)) {
        throw new ClientError("El cuerpo de la petición debe ser un objeto JSON.", "routing-import-invalid");
    }
    if (body.document !== undefined && body.routingText !== undefined) {
        throw new ClientError("Envía «document» o «routingText», nunca ambos.", "routing-import-invalid");
    }
    if (typeof body.routingText === "string") {
        const bytes = Buffer.byteLength(body.routingText, "utf8");
        if (bytes > MAX_IMPORT_TEXT_BYTES) {
            throw new ClientError(
                `El routing.json importado supera el máximo de ${MAX_IMPORT_TEXT_BYTES} bytes.`,
                "routing-import-too-large"
            );
        }
        let parsed;
        try {
            parsed = JSON.parse(body.routingText);
        } catch {
            throw new ClientError("El texto importado no es JSON válido.", "routing-import-bad-json");
        }
        return parsed;
    }
    if (body.document === undefined || body.document === null) {
        throw new ClientError("Falta el documento a importar («document» o «routingText»).", "routing-import-invalid");
    }
    return body.document;
}

/**
 * Strict validation of an imported routing document: whitelist, types,
 * catalog-confirmed pins and the prompt-safety gate. Never writes anything.
 *
 * @param {any} document - the imported routing document
 * @param {import("../routing/types.mjs").CatalogProvider[]} [catalog] - live catalog (array of providers);
 *   an empty/absent catalog is a no-op for pin validation (resolveOrNull semantics)
 * @returns {Record<string, any>} the same document, validated
 * @throws {ClientError} routing-import-invalid / routing-import-unknown-fields /
 *   pins-unconfirmed / profile-prompt-unsafe
 */
export function validateRoutingImportDocument(document, catalog) {
    rejectUnknownKeys(document, DOCUMENT_KEYS, "El routing.json importado");
    if (document.version !== undefined && typeof document.version !== "number") {
        throw new ClientError("«version» debe ser un número.", "routing-import-invalid");
    }
    if (document.providerLabels !== undefined) {
        if (!isPlainObject(document.providerLabels)
            || Object.values(document.providerLabels).some((label) => typeof label !== "string")) {
            throw new ClientError("«providerLabels» debe mapear ids de proveedor a textos.", "routing-import-invalid");
        }
    }
    if (!isPlainObject(document.roles)) {
        throw new ClientError("El documento importado necesita una sección «roles».", "routing-import-invalid");
    }
    for (const [role, pin] of Object.entries(document.roles)) {
        if (!/** @type {string[]} */ (WORKFLOW_ROLES).includes(role)) {
            throw new ClientError(`Rol desconocido en «roles»: ${role}.`, "routing-import-unknown-fields");
        }
        rejectUnknownKeys(pin, ROLE_PIN_KEYS, `El pin del rol «${role}»`);
        if (typeof pin.model !== "string" || !pin.model) {
            throw new ClientError(`El rol «${role}» necesita un «model».`, "routing-import-invalid");
        }
        if (pin.effort !== undefined && typeof pin.effort !== "string") {
            throw new ClientError(`El «effort» del rol «${role}» debe ser un texto.`, "routing-import-invalid");
        }
        if (pin.fallback !== undefined) assertStringArray(pin.fallback, `El «fallback» del rol «${role}»`);
    }
    if (document.subagents !== undefined) {
        rejectUnknownKeys(document.subagents, SUBAGENTS_KEYS, "La sección «subagents»");
        if (document.subagents.agents !== undefined) {
            if (!isPlainObject(document.subagents.agents)) {
                throw new ClientError("«subagents.agents» debe ser un objeto.", "routing-import-invalid");
            }
            for (const [agent, pin] of Object.entries(document.subagents.agents)) {
                rejectUnknownKeys(pin, SUBAGENT_PIN_KEYS, `El pin del subagente «${agent}»`);
                if (typeof pin.model !== "string" || !pin.model) {
                    throw new ClientError(`El subagente «${agent}» necesita un «model».`, "routing-import-invalid");
                }
                if (pin.fallback !== undefined) assertStringArray(pin.fallback, `El «fallback» del subagente «${agent}»`);
            }
        }
        if (document.subagents.disabledSubagents !== undefined) {
            assertStringArray(document.subagents.disabledSubagents, "«subagents.disabledSubagents»");
        }
        for (const key of ["maxConcurrency", "maxDepth"]) {
            const value = document.subagents[key];
            if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
                throw new ClientError(`«subagents.${key}» debe ser un número no negativo.`, "routing-import-invalid");
            }
        }
    }
    if (document.activeRouter !== undefined && document.activeRouter !== null) {
        const active = document.activeRouter;
        if (typeof active !== "string" && !isPlainObject(active)) {
            throw new ClientError("«activeRouter» debe ser un nombre o un objeto.", "routing-import-invalid");
        }
        if (isPlainObject(active)) {
            rejectUnknownKeys(active, ACTIVE_ROUTER_KEYS, "El «activeRouter»");
            if (active.routes !== undefined) {
                if (!Array.isArray(active.routes)) {
                    throw new ClientError("«activeRouter.routes» debe ser una lista.", "routing-import-invalid");
                }
                for (const [index, route] of active.routes.entries()) {
                    rejectUnknownKeys(route, ACTIVE_ROUTER_ROUTE_KEYS, `La ruta ${index} de «activeRouter»`);
                    if (route.models !== undefined) assertStringArray(route.models, `«activeRouter.routes[${index}].models»`);
                }
            }
            if (active.fallbackOrder !== undefined) assertStringArray(active.fallbackOrder, "«activeRouter.fallbackOrder»");
        }
        // Issue #879/#892 gate reused from profiles.mjs: the import is the trust
        // boundary, so free text that could forge the policy section is rejected.
        assertActiveRouterNoPromptUnsafe({ activeRouter: active });
    }
    // Issue #388: every pin must be confirmable by the live catalog.
    const models = modelsFromCatalog(Array.isArray(catalog) ? catalog : []);
    assertValidModelPins(document, models);
    return document;
}

/** Recursively masks values under secret-looking keys (defense in depth: the
 *  whitelist already rejects unknown keys, but providerLabels is keyed by
 *  user-chosen provider ids). */
function redactSecrets(value) {
    if (Array.isArray(value)) return value.map(redactSecrets);
    if (!isPlainObject(value)) return value;
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, item] of Object.entries(value)) {
        out[key] = SECRET_KEY_RE.test(key) ? "[redacted]" : redactSecrets(item);
    }
    return out;
}

function rawJson(value) {
    return value === undefined ? null : JSON.stringify(value);
}

/**
 * Field-level diff between the current routing and an imported document, for
 * the dry-run preview. Pure: no writes, no catalog calls.
 *
 * @param {Record<string, any>} imported - the validated imported document
 * @param {Record<string, any>} current - the current routing (loadRouting result)
 * @returns {{ changes: Array<{ path: string, before: unknown, after: unknown }>, changeCount: number }}
 */
export function buildRoutingImportPreview(imported, current) {
    /** @type {Array<{ path: string, before: unknown, after: unknown }>} */
    const changes = [];
    const push = (path, before, after) => {
        // Compare the RAW values (so a changed secret-looking value still shows as
        // a change) but only ever emit the redacted form: the preview travels over
        // HTTP, so a secret value (e.g. a providerLabel keyed like a token) must
        // never appear in the diff payload (#916: no token values on the wire).
        if (rawJson(before) !== rawJson(after)) {
            changes.push({ path, before: redactSecrets(before), after: redactSecrets(after) });
        }
    };
    const now = isPlainObject(current) ? current : {};
    push("version", now.version, imported.version);
    push("providerLabels", now.providerLabels, imported.providerLabels);
    const rolesNow = isPlainObject(now.roles) ? now.roles : {};
    const rolesNext = isPlainObject(imported.roles) ? imported.roles : {};
    for (const role of [...new Set([...Object.keys(rolesNow), ...Object.keys(rolesNext)])]) {
        push(`roles.${role}`, rolesNow[role], rolesNext[role]);
    }
    const subsNow = isPlainObject(now.subagents) ? now.subagents : {};
    const subsNext = isPlainObject(imported.subagents) ? imported.subagents : {};
    for (const key of SUBAGENTS_KEYS) push(`subagents.${key}`, subsNow[key], subsNext[key]);
    const agentsNow = isPlainObject(subsNow.agents) ? subsNow.agents : {};
    const agentsNext = isPlainObject(subsNext.agents) ? subsNext.agents : {};
    for (const agent of [...new Set([...Object.keys(agentsNow), ...Object.keys(agentsNext)])]) {
        push(`subagents.agents.${agent}`, agentsNow[agent], agentsNext[agent]);
    }
    push("activeRouter", now.activeRouter, imported.activeRouter);
    return { changes, changeCount: changes.length };
}

/**
 * Full dry-run plan: parse + validate + diff, without persisting anything.
 *
 * @param {object} options
 * @param {any} options.body - the parsed request body
 * @param {Record<string, any>} options.current - current routing document
 * @param {import("../routing/types.mjs").CatalogProvider[]} [options.catalog]
 * @returns {{ document: Record<string, any>, preview: { changes: Array<object>, changeCount: number } }}
 */
export function planRoutingImport({ body, current, catalog }) {
    const document = parseRoutingImportInput(body);
    validateRoutingImportDocument(document, catalog);
    const preview = buildRoutingImportPreview(document, current);
    return { document, preview };
}

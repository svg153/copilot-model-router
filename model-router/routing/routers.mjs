// Router validation, application, and decision logic.
// Issue #445: extracted from routing-core.mjs.
// Note: normalizeRouterDoc stays in routing-core.mjs (pinned by client-error-contract.test.mjs).

import { ClientError } from "./errors.mjs";
import { WORKFLOW_ROLES } from "./constants.mjs";
import { resolveOrNull } from "./resolution.mjs";
import { modelsFromCatalog } from "./catalog.mjs";
import { sanitizePromptText } from "./prompt-safety.mjs";

// ============================== Routers (issue #68) ==============================
//
// Router policy lives in core because validation and role mapping are pure
// functions; the on-disk side (load/save/delete/undo of the routers directory)
// is in routing-persistence.mjs.

export const ROUTER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Issue #162 (fuzz): ROUTER_NAME_RE alone lets lowercase Windows device names
 * through — con, prn, aux, nul, com1-com9, lpt1-lpt9. On Windows the name is
 * reserved whatever the extension: writing `nul.json` does not create a file,
 * the bytes are swallowed by the device and readdir never sees the router, so
 * a save would report success while the router silently never exists. The
 * fuzz suite proved it (probe on Windows 11: rename/writeFile to con.json and
 * nul.json both "succeed", the routers directory stays empty). Names used as
 * router filenames must therefore clear the regex AND this list.
 */
export const ROUTER_NAME_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/**
 * Whether `name` is safe to reach join(ROUTERS_DIR, `${name}.json`).
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isSafeRouterName(name) {
    return ROUTER_NAME_RE.test(name) && !ROUTER_NAME_RESERVED_RE.test(name);
}

/**
 * `JSON.parse` rejects a leading UTF-8 BOM, which PowerShell's Set-Content and
 * several editors happily add. Without this, a perfectly good config file looks
 * corrupt and gets replaced by generated defaults on the next save.
 *
 * @param {string} raw - the file text (a leading UTF-8 BOM is tolerated).
 * @returns {any} the parsed JSON value; throws SyntaxError when malformed.
 */
export function parseRouting(raw) {
    return JSON.parse(String(raw).replace(/^\uFEFF/, ""));
}

/**
 * Keyword hints that map a route (by name, `when` or `guidance`) onto a
 * workflow role when a router is applied. Matching is deliberately loose: the
 * first route matching a role wins, and a role with no matching route keeps
 * its current pin.
 */
const ROLE_ROUTE_HINTS = {
    verify: /verif|review|test|check|comprob|valid/i,
    plan: /architect|design|reason|analy|planif|plan|estrateg/i,
    orchestrate: /orchestr|coordinat|descompos|decompos|deleg/i,
    execute: /quick|simple|edit|doc|rename|bulk|mechanic|implement|code|execut|refactor|trivial/i,
};

/**
 * Builds the routing.json patch that applies a router: role pins from the
 * matched routes plus the router definition snapshot as routing.activeRouter.
 *
 * A role whose route contains any id the live catalog cannot confirm is left
 * unpinned and the ids are reported in `unresolved` — the extension never
 * substitutes a different model for one that does not resolve.
 *
 * @param {import("./types.mjs").RouterDoc} router
 * @param {import("./types.mjs").CatalogProvider[]} [catalog]
 * @returns {import("./types.mjs").RouterPatchResult}
 */
export function applyRouterPatch(router, catalog = []) {
    if (!router || typeof router !== "object" || !Array.isArray(router.routes) || !router.routes.length) {
        throw new ClientError("El router no tiene rutas válidas que aplicar.", "router-no-valid-routes");
    }
    const models = modelsFromCatalog(catalog);
    /** @type {Record<string, import("./types.mjs").RolePin>} */
    const roles = {};
    /** @type {Record<string, string>} */
    const matched = {};
    const unresolved = [];
    for (const role of WORKFLOW_ROLES) {
        const hint = ROLE_ROUTE_HINTS[role];
        const route = router.routes.find(
            (entry) =>
                hint.test(entry.name) ||
                (typeof entry.when === "string" && hint.test(entry.when)) ||
                (typeof entry.guidance === "string" && hint.test(entry.guidance))
        );
        if (!route) continue;
        const resolved = route.models.map((id) => resolveOrNull(id, models));
        const missing = route.models.filter((id, index) => resolved[index] === null);
        if (missing.length) {
            unresolved.push(...missing);
            continue;
        }
        roles[role] = { model: /** @type {import("./types.mjs").ModelId} */ (resolved[0]), ...(route.effort ? { effort: route.effort } : {}) };
        matched[role] = route.name;
    }
    /** @type {import("./types.mjs").RouterDoc} */
    const activeRouter = {
        name: router.name,
        ...(router.displayName ? { displayName: router.displayName } : {}),
        switching: router.switching === "auto" ? "auto" : "manual",
        // Issue #838: carry the opt-in failover chain into the routing.json
        // snapshot so the applied router keeps its failover configuration.
        ...(Array.isArray(router.fallbackOrder) && router.fallbackOrder.length
            ? { fallbackOrder: [...router.fallbackOrder] }
            : {}),
        routes: router.routes.map((route) => ({
            name: route.name,
            models: [...route.models],
            ...(route.effort ? { effort: route.effort } : {}),
            ...(route.when ? { when: route.when } : {}),
            ...(route.guidance ? { guidance: route.guidance } : {}),
            enforcement: route.enforcement === "required" ? "required" : "preferred",
        })),
    };
    return { patch: { roles, activeRouter }, unresolved, matched };
}

/**
 * The prompt the cheap decider model receives to pick one route for a task.
 *
 * @param {import("./types.mjs").RouterDoc | null | undefined} router
 * @param {string} task
 * @param {string} [stage]
 * @returns {string}
 */
export function routerDecidePrompt(router, task, stage = "task") {
    const routeLines = (Array.isArray(router?.routes) ? router.routes : [])
        .map((route) => {
            // Issue #856: free-text fields are sanitized before interpolation so
            // a config value cannot forge prompt lines or section delimiters.
            const bits = [`- ${sanitizePromptText(route.name)}: models ${(route.models ?? []).join(", ")}`];
            if (route.when) bits.push(`when: ${sanitizePromptText(route.when)}`);
            if (route.guidance) bits.push(`guidance: ${sanitizePromptText(route.guidance)}`);
            return bits.join("; ");
        })
        .join("\n");
    return [
        "You are the routing decider for the Model Router extension.",
        "Pick exactly ONE route that best fits the work described, using each route's `when` criterion.",
        "Prefer the cheaper route unless the task clearly needs more capability.",
        'Return only a JSON object, no prose: {"route": "<route name>", "reason": "<one short sentence>"}.',
        "",
        `Router "${sanitizePromptText(router?.name ?? "")}" routes:`,
        routeLines,
        "",
        `Stage: ${stage}`,
        `Task: ${task}`,
    ].join("\n");
}

/**
 * Parses the decider's strict-JSON answer. Tolerates code fences and prose
 * around the object and matches route names case-insensitively; anything that
 * does not name a real route returns null, so callers keep their default model
 * instead of guessing.
 *
 * @param {unknown} text - the decider's raw answer (string, or any JSON-able value).
 * @param {import("./types.mjs").RouterDoc | null | undefined} router
 * @returns {import("./types.mjs").RouteDecision | null}
 */
export function parseRouteDecision(text, router) {
    if (!router || !Array.isArray(router.routes) || !router.routes.length) return null;
    const raw =
        typeof text === "string" ? text : text === null || text === undefined ? "" : JSON.stringify(text);
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    let payload;
    try {
        payload = JSON.parse(raw.slice(start, end + 1));
    } catch {
        return null;
    }
    if (!payload || typeof payload.route !== "string") return null;
    const wanted = payload.route.trim().toLowerCase();
    if (!wanted) return null;
    const route =
        router.routes.find((entry) => entry.name.toLowerCase() === wanted) ??
        router.routes.find((entry) => wanted.includes(entry.name.toLowerCase()));
    if (!route) return null;
    return {
        route: route.name,
        model: typeof route.models?.[0] === "string" ? route.models[0] : null,
        effort: typeof route.effort === "string" ? route.effort : null,
        reason: typeof payload.reason === "string" ? payload.reason.trim() : "",
    };
}

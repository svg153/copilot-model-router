// Issue #915: pure contract of the «Historial» (router history) panel. The
// panel lists the persisted decision log from GET /routers/history (token-
// guarded, persistence/history-store.mjs #898) as { at, event, router }
// triples, newest-first, and its restore button walks the undo snapshot
// stack (POST /routers/history/restore). The canvas client mirrors these
// functions inline (same pattern as router-health.mjs with its «Salud»
// panel): plain display rows built with el()/textContent only — this module
// never returns HTML. Missing data renders as "n/a"; the listing is fetched
// on demand («Actualizar historial» + after every restore) and never runs
// inside the routerDecide hot path.

const NA = "n/a";

/** The fixed event vocabulary the server appends to the log. */
const KNOWN_EVENTS = [
    "router-save",
    "router-delete",
    "router-import",
    "router-import-router",
    "router-import-bulk",
    "router-apply",
    "router-undo",
    "router-restore",
];

function cleanText(value) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Display value for a single log entry: "at · event" plus the router name
 * when the entry carries one. Blank fields degrade to "n/a" instead of
 * vanishing, so a malformed entry is visible, never silently dropped.
 *
 * @param {unknown} entry one { at, event, router } triple in any shape
 * @param {"es"|"en"} lang
 * @returns {string}
 */
export function historyEntryText(entry, lang = "es") {
    if (!isPlainObject(entry)) return NA;
    const at = cleanText(entry.at) ?? NA;
    const event = cleanText(entry.event) ?? NA;
    const router = cleanText(entry.router);
    const label = lang === "en" ? "router" : "router";
    return router ? `${at} · ${event} · ${label}: ${router}` : `${at} · ${event}`;
}

/**
 * Sanitized log rows from the GET /routers/history payload, newest-first
 * (the server already orders them that way; this only validates the shape).
 *
 * @param {unknown} payload GET /routers/history payload in any shape
 * @returns {Array<{ at: string, event: string, router: string | null }>}
 */
export function historyRows(payload) {
    const root = isPlainObject(payload) ? payload : {};
    const entries = Array.isArray(root.entries) ? root.entries : [];
    return entries.filter(isPlainObject).map((entry) => ({
        at: cleanText(entry.at) ?? "",
        event: cleanText(entry.event) ?? "",
        router: cleanText(entry.router),
    }));
}

/**
 * True when the event is part of the server's fixed vocabulary; anything
 * else is shown raw (the log is append-only and may gain events later).
 *
 * @param {unknown} event
 * @returns {boolean}
 */
export function isKnownHistoryEvent(event) {
    return KNOWN_EVENTS.includes(event);
}

/**
 * Display value for the summary line: how many entries are listed, the
 * persistence cap when the server reports one, and the undo depth the
 * restore button will pop.
 *
 * @param {unknown} payload GET /routers/history payload in any shape
 * @param {"es"|"en"} lang
 * @returns {string}
 */
export function historySummary(payload, lang = "es") {
    const root = isPlainObject(payload) ? payload : {};
    const rows = historyRows(root);
    if (!rows.length) return lang === "en" ? "no entries yet" : "sin entradas todavía";
    const persistence = isPlainObject(root.persistence) ? root.persistence : {};
    const cap = Number.isInteger(persistence.cap) && persistence.cap >= 0 ? persistence.cap : null;
    const undos = Number.isInteger(root.undos) && root.undos >= 0 ? root.undos : null;
    const parts = lang === "en"
        ? [`${rows.length} ${rows.length === 1 ? "entry" : "entries"}`]
        : [`${rows.length} ${rows.length === 1 ? "entrada" : "entradas"}`];
    if (cap !== null) parts.push(lang === "en" ? `cap ${cap}` : `límite ${cap}`);
    if (undos !== null) {
        parts.push(lang === "en" ? `${undos} undo level(s) available` : `${undos} nivel(es) de deshacer disponibles`);
    }
    return parts.join(" · ");
}

/**
 * Empty-state text for the list when the payload carries no entries.
 *
 * @param {"es"|"en"} lang
 * @returns {string}
 */
export function historyEmptyText(lang = "es") {
    return lang === "en"
        ? "No entries yet: save, import or apply a router, then press «Refresh history»."
        : "Sin entradas todavía: guarda, importa o aplica un router y pulsa «Actualizar historial».";
}

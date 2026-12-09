// Issue #890: pure contract of the «Salud» (router health) panel. The panel
// aggregates four existing pieces without adding any new endpoint:
//   - saved-router drift   (GET /routers/drift, issue #878 — { checked, stale })
//   - active pins          (local routing state: roles + subagents with a model)
//   - last failover trail  (BOOT.failoverTrail, issue #877 — reuses
//                           renderer/failover-trail.mjs verbatim)
//   - metrics snapshot     (GET /routers/metrics, issue #786 —
//                           { history, metrics: { totals, routers } })
// The canvas client mirrors these functions inline (same pattern as
// failover-trail.mjs with renderFailoverTrail): plain display rows built with
// defs()/el()/textContent only — this module never returns HTML. Missing data
// renders as "n/a"; the panel is fetched on demand (page load / «Refresh
// data») and never runs inside the routerDecide hot path.

import { formatFailoverTrail } from "./failover-trail.mjs";

const NA = "n/a";

/** Workflow roles inspected for pinned models, in display order. */
const PINNED_ROLES = ["orchestrate", "plan", "execute", "verify"];

function cleanText(value) {
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Models actively pinned in the routing state, as "scope: model" strings.
 * Workflow roles first (in the fixed role order), then subagents in key
 * order. Empty/blank models are skipped.
 *
 * @param {unknown} state routing state ({ roles, subagents }) in any shape
 * @returns {string[]}
 */
export function activePins(state) {
    const pins = [];
    const root = isPlainObject(state) ? state : {};
    const roles = isPlainObject(root.roles) ? root.roles : {};
    for (const role of PINNED_ROLES) {
        const model = cleanText(isPlainObject(roles[role]) ? roles[role].model : null);
        if (model) pins.push(`${role}: ${model}`);
    }
    const subagents = isPlainObject(root.subagents) ? root.subagents : {};
    const agents = isPlainObject(subagents.agents) ? subagents.agents : {};
    for (const type of Object.keys(agents)) {
        const model = cleanText(isPlainObject(agents[type]) ? agents[type].model : null);
        if (model) pins.push(`${type}: ${model}`);
    }
    return pins;
}

/**
 * Display value for the drift row. The reason labels stay in their raw
 * enum form ("unknown" / "ambiguous") — they are fixed server-side values,
 * not prose.
 *
 * @param {unknown} drift GET /routers/drift payload in any shape
 * @param {"es"|"en"} lang
 * @returns {string}
 */
export function driftValue(drift, lang = "es") {
    if (!isPlainObject(drift)) return NA;
    if (drift.checked !== true) return lang === "en" ? "unchecked (empty catalog)" : "sin comprobar (catálogo vacío)";
    const stale = Array.isArray(drift.stale) ? drift.stale : [];
    if (!stale.length) return lang === "en" ? "no stale ids" : "sin ids obsoletos";
    return stale.map((report) => {
        if (!isPlainObject(report)) return null;
        const name = cleanText(report.name) || "?";
        const ids = (Array.isArray(report.staleIds) ? report.staleIds : [])
            .filter((entry) => isPlainObject(entry) && cleanText(entry.id))
            .map((entry) => {
                const reason = entry.reason === "unknown" || entry.reason === "ambiguous" ? ` (${entry.reason})` : "";
                return `${entry.id.trim()}${reason}`;
            });
        return ids.length ? `${name}: ${ids.join(", ")}` : name;
    }).filter(Boolean).join(" · ") || (lang === "en" ? "no stale ids" : "sin ids obsoletos");
}

/**
 * Display value for the metrics row: the totals counters of the snapshot
 * plus how many routers carry their own bucket.
 *
 * @param {unknown} metrics GET /routers/metrics snapshot in any shape
 * @param {"es"|"en"} lang
 * @returns {string}
 */
export function metricsValue(metrics, lang = "es") {
    const snapshot = isPlainObject(metrics) ? metrics : {};
    const inner = isPlainObject(snapshot.metrics) ? snapshot.metrics : {};
    const totals = isPlainObject(inner.totals) ? inner.totals : null;
    if (!totals) return NA;
    const count = (kind) => (Number.isInteger(totals[kind]) && totals[kind] >= 0 ? totals[kind] : 0);
    const routers = isPlainObject(inner.routers) ? Object.keys(inner.routers).length : 0;
    return lang === "en"
        ? `apply OK: ${count("applyOk")} · apply fail: ${count("applyFail")} · import OK: ${count("importOk")} · undo OK: ${count("undoOk")} · routers: ${routers}`
        : `aplicar OK: ${count("applyOk")} · fallo al aplicar: ${count("applyFail")} · importar OK: ${count("importOk")} · deshacer OK: ${count("undoOk")} · routers: ${routers}`;
}

/**
 * Display rows for the health panel: [[label, value], ...] in the fixed order
 * drift / pins / last failover / metrics. The failover row reuses
 * formatFailoverTrail (issue #877 contract), so the trail summary is identical
 * to the one the routing tab renders.
 *
 * @param {{ drift?: unknown, pins?: unknown, trail?: unknown, metrics?: unknown }} [data]
 * @param {"es"|"en"} [lang] UI language ("es" when omitted)
 * @returns {Array<[string, string]>}
 */
export function routerHealthRows(data = {}, lang = "es") {
    const root = isPlainObject(data) ? data : {};
    const pins = Array.isArray(root.pins) ? root.pins : null;
    const labels = lang === "en"
        ? { drift: "Router drift", pins: "Active pins", trail: "Last failover", metrics: "Metrics" }
        : { drift: "Drift de routers", pins: "Pins activos", trail: "Último failover", metrics: "Métricas" };
    return [
        [labels.drift, driftValue(root.drift, lang)],
        [labels.pins, pins === null ? NA : pins.length ? pins.join(", ") : (lang === "en" ? "(no pins)" : "(sin pins)")],
        [labels.trail, formatFailoverTrail(root.trail, lang)],
        [labels.metrics, metricsValue(root.metrics, lang)],
    ];
}

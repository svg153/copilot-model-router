// Issue #877: pure contract module for the failover trail surfaced on the
// canvas routing tab («Trail de failover» / "Failover trail").
//
// The workflow server side already reports the trail: router-decide returns
// `servedBy`/`fallbackUsed` at the top level, plan-then-execute returns a
// `failover` key with those fields per delegation stage, and
// routing/failover.mjs runWithFailover adds an `attempts` trail
// (`[{ model, outcome, error? }]`). This module is the single source of truth
// for how those raw values map to display rows, so the node tests and the
// embedded client (client-routing.mjs mirrors the rules inline, the same way
// client-sse.mjs mirrors message-contract.mjs) evolve against one fixed shape.
//
// Hard rules pinned here:
//   - Sanitization: only non-empty trimmed strings survive; the `error` field
//     of attempts is ALWAYS dropped (provider response text must never reach
//     the UI or logs — no tokens, no credentials).
//   - Null/empty renders as "n/a" (FAIL_OVER_TRAIL_NA) and never breaks the
//     layout: a missing value becomes a placeholder string, never undefined.
//   - Pure ESM, no DOM and no server imports, so node:test can pin it.

/** Placeholder rendered for every value the server has not reported. */
export const FAIL_OVER_TRAIL_NA = "n/a";

// Issue #889: the type predicate is annotation-only (no runtime change), but it
// lets tsc narrow `raw` after the guard now that server/ pulls this module into
// the #499 type-check scope via failover-trail-store.mjs.
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value) {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Normalize a raw failover trail into a display-ready shape. Accepts the raw
 * shapes the workflows already report:
 *   router-decide result:    { servedBy, fallbackUsed }
 *   plan-then-execute stage: { servedBy, fallbackUsed }
 *   runWithFailover trail:   { servedBy, fallbackUsed, attempts }
 * Anything missing or malformed becomes null (rendered as "n/a").
 *
 * @param {unknown} raw
 * @returns {{ servedBy: string | null, fallbackUsed: boolean | null, attempts: Array<{ model: string, outcome: string }> | null }}
 */
export function normalizeFailoverTrail(raw) {
    if (!isPlainObject(raw)) {
        return { servedBy: null, fallbackUsed: null, attempts: null };
    }
    const servedBy = cleanText(raw.servedBy);
    const fallbackUsed = typeof raw.fallbackUsed === "boolean" ? raw.fallbackUsed : null;
    let attempts = null;
    if (Array.isArray(raw.attempts)) {
        const cleaned = [];
        for (const entry of raw.attempts) {
            if (!isPlainObject(entry)) continue;
            const model = cleanText(entry.model);
            const outcome = cleanText(entry.outcome);
            if (!model || !outcome) continue;
            // `error` and every other key are dropped on purpose: only
            // model + outcome are display-safe.
            cleaned.push({ model, outcome });
        }
        attempts = cleaned.length > 0 ? cleaned : null;
    }
    return { servedBy, fallbackUsed, attempts };
}

function labels(lang) {
    return lang === "en"
        ? { servedBy: "Served by", fallbackUsed: "Fallback used", attempts: "Attempts" }
        : { servedBy: "Servido por", fallbackUsed: "Fallback usado", attempts: "Intentos" };
}

/**
 * Display rows for the canvas: [[label, value], ...] in the fixed order
 * served by / fallback used / attempts. Values are plain strings; missing
 * data renders as "n/a". The canvas builds the DOM with el()/textContent
 * only — this module never returns HTML.
 *
 * @param {unknown} raw raw trail in any of the shapes above
 * @param {"es"|"en"} [lang] UI language ("es" when omitted)
 * @returns {Array<[string, string]>}
 */
export function failoverTrailRows(raw, lang) {
    const trail = normalizeFailoverTrail(raw);
    const text = labels(lang);
    const servedBy = trail.servedBy ?? FAIL_OVER_TRAIL_NA;
    const fallbackUsed = trail.fallbackUsed === null
        ? FAIL_OVER_TRAIL_NA
        : lang === "en" ? (trail.fallbackUsed ? "yes" : "no") : (trail.fallbackUsed ? "sí" : "no");
    const attempts = trail.attempts === null
        ? FAIL_OVER_TRAIL_NA
        : trail.attempts.map((entry) => `${entry.model}: ${entry.outcome}`).join(", ");
    return [
        [text.servedBy, servedBy],
        [text.fallbackUsed, fallbackUsed],
        [text.attempts, attempts],
    ];
}

/**
 * One-line summary of the trail ("Servido por: X · Fallback usado: no ·
 * Intentos: n/a"), for titles, logs and tests. Uses the same rows and the
 * same "n/a" placeholders, so it never contains unsanitized raw fields.
 *
 * @param {unknown} raw raw trail in any of the shapes above
 * @param {"es"|"en"} [lang] UI language ("es" when omitted)
 * @returns {string}
 */
export function formatFailoverTrail(raw, lang) {
    return failoverTrailRows(raw, lang).map(([label, value]) => `${label}: ${value}`).join(" · ");
}

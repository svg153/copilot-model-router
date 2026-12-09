// Shared sanitizer for free-text config values interpolated into agent prompts
// (issue #856, XPIA hardening).
//
// `route.when`, `route.guidance`, `router.displayName` and friends come from
// local config (user-authored files, profile imports, loopback+token HTTP) and
// are only trimmed during normalization, so a value could carry raw newlines or
// a literal `</model-routing-policy>` and break out of the delimited sections of
// the injected policy or the decider prompt. This helper is applied at
// interpolation time only — the stored config keeps the original text.

/**
 * Neutralize a free-text value for interpolation into an agent prompt:
 * collapse control characters (including newlines and tabs) into single
 * spaces and escape angle brackets so the value can neither open a new line
 * nor close or forge a section delimiter.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizePromptText(value) {
    if (typeof value !== "string") return "";
    return value
        // eslint-disable-next-line no-control-regex -- issue #856: collapsing control characters (newlines, tabs, …) is the whole point of this guard.
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .trim();
}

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

// Issue #879: the import-time counterpart of sanitizePromptText. Sanitizing at
// interpolation time (#856/#865) already neutralizes a malicious value on the
// wire, but an imported profile should not silently persist text that can only
// survive because of that runtime escape — the trust boundary is the import.
// A free-text value is prompt-unsafe when it carries raw control characters
// (the same class sanitizePromptText collapses: newlines, tabs, …) or a literal
// `<model-routing-policy>` / `</model-routing-policy>` section delimiter, which
// is the exact token that would forge or close a policy section.
const PROMPT_SECTION_DELIMITER_RE = /<\/?\s*model-routing-policy\s*>/i;

/**
 * Whether a free-text config value (displayName, description, route `when` or
 * `guidance`) carries content that must never be persisted from an imported
 * profile: raw control characters or a forged policy section delimiter.
 * Reuses the same control-character class as sanitizePromptText.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function hasPromptUnsafeContent(value) {
    if (typeof value !== "string") return false;
    // eslint-disable-next-line no-control-regex -- issue #879: detecting control characters is the whole point of this guard.
    return /[\u0000-\u001f\u007f]/.test(value) || PROMPT_SECTION_DELIMITER_RE.test(value);
}

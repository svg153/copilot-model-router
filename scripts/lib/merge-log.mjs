// Issue #543: parser estructurado único para la extracción de PRs mergeados
// desde los formatos estandarizados que produce GitHub:
//
//   1. Mensajes de squash-merge: "título (#NNN)" (o "título (#NNN) (#MMM)"
//      cuando hubo rebase; el último número entre paréntesis es el PR real).
//   2. Bullets del --generate-notes de una release:
//      "* Título by @autor in https://github.com/o/r/pull/NNN".
//   3. La línea "**Full Changelog**: <url>" del mismo cuerpo.
//
// generate-release-notes.mjs y update-changelog.mjs consuman este módulo para
// que exista UNA única definición de cada heurística (criterio de aceptación
// de #543: sin duplicación). Los parseos se hacen sobre formatos fijos y
// documentados por GitHub, nunca sobre texto libre arbitrario: cuando el
// formato no coincide exactamente, el parser devuelve null/omitido en lugar de
// adivinar (no over-inclusive).

/** True when `s` is a non-empty run of ASCII digits (no regex sobre texto libre). */
function isDigits(s) {
    if (typeof s !== "string" || s.length === 0) return false;
    for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i);
        if (c < 0x30 || c > 0x39) return false;
    }
    return true;
}

/**
 * Parsea el formato estándar de squash-merge de GitHub: la primera línea del
 * mensaje termina en "(#N)". Devuelve { title, prNumber } donde prNumber es el
 * último número entre paréntesis al final (el PR real en main) o null cuando
 * el mensaje no sigue el formato (chore, docs, números fuera de paréntesis,
 * paréntesis con texto, etc.). Sin regex sobre texto libre: inspección
 * estructurada del sufijo.
 *
 * @param {string} message - Mensaje de commit completo (solo se usa la 1ª línea).
 * @returns {{ title: string, prNumber: number | null }}
 */
export function parseSquashCommitMessage(message) {
    const firstLine = String(message ?? "").split("\n")[0];
    const trimmed = firstLine.trimEnd();
    if (!trimmed.endsWith(")")) {
        return { title: firstLine, prNumber: null };
    }
    const open = trimmed.lastIndexOf("(");
    if (open === -1) {
        return { title: firstLine, prNumber: null };
    }
    const inner = trimmed.slice(open + 1, -1);
    // El formato de GitHub es "(#N)": almohadilla seguida solo de dígitos.
    if (!inner.startsWith("#") || !isDigits(inner.slice(1))) {
        return { title: firstLine, prNumber: null };
    }
    return {
        title: trimmed.slice(0, open).trimEnd(),
        prNumber: Number(inner.slice(1)),
    };
}

/**
 * Extrae números de PR desde una lista de mensajes de commit squash-merge.
 * Función pura: recibe strings, devuelve números únicos sin duplicados.
 * Omite commits que no terminan en (#N) (chore, docs, etc.).
 *
 * @param {string[]} commitMessages - Lista de mensajes de commit.
 * @returns {number[]} Números de PR en orden de aparición, sin duplicados.
 */
export function extractPrsFromCommits(commitMessages) {
    const nums = [];
    const seen = new Set();
    for (const msg of commitMessages ?? []) {
        const { prNumber } = parseSquashCommitMessage(msg);
        if (prNumber !== null && !seen.has(prNumber)) {
            seen.add(prNumber);
            nums.push(prNumber);
        }
    }
    return nums;
}

// Formato fijo y documentado del bullet --generate-notes:
//   "* Título by @autor in https://.../pull/N"
// El patrón ancla el formato completo (inicio y fin de línea), no busca el
// número en texto libre: una línea que no coincide exactamente devuelve null.
const PR_BULLET_RE = /^\*\s+(.+?)\s+by\s+@\S+\s+in\s+(https?:\/\/\S+\/pull\/(\d+))\s*$/;

/**
 * Parsea un bullet "* Título by @autor in <url del PR>" del cuerpo de una
 * release (--generate-notes). Devuelve { title, url, prNumber } o null si la
 * línea no sigue el formato exacto.
 *
 * @param {string} line - Línea del cuerpo de la release.
 * @returns {{ title: string, url: string, prNumber: number } | null}
 */
export function parseMergedPrBullet(line) {
    const m = String(line ?? "").match(PR_BULLET_RE);
    if (!m) return null;
    return { title: m[1], url: m[2], prNumber: Number(m[3]) };
}

// "**Full Changelog**: https://github.com/o/r/compare/v1...v2"
const FULL_CHANGELOG_RE = /\*\*Full Changelog\*\*:\s*(\S+)/;

/**
 * Extrae la URL de la línea "**Full Changelog**: <url>" de un cuerpo de
 * release, o null si no está presente.
 *
 * @param {string} line - Línea del cuerpo de la release.
 * @returns {string | null}
 */
export function parseFullChangelogLine(line) {
    const m = String(line ?? "").match(FULL_CHANGELOG_RE);
    return m ? m[1] : null;
}

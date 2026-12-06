/**
 * Normalize a model identifier for comparison and lookup in the enrichment
 * snapshot.
 *
 * The runtime, the build script, and the client all rely on the same reduced
 * form so that ids like "claude-opus-5.5" and the leaderboard's
 * "claudeopus55" can be matched against each other.  Rules:
 *
 *  1. Null / undefined → empty string (never crashes).
 *  2. All characters are lowercased.
 *  3. Every run of non-alphanumeric characters is removed (hyphens, dots,
 *     spaces, slashes, Chinese characters used as vendor separators, etc.).
 *
 * Consumers MUST NOT pass a provider-qualified id (e.g.
 * "google/gpt-oss-20b") — split the id at "/" before normalizing or the
 * provider segment leaks into the key and breaks snapshot lookups.
 */
export function normalizeId(value) {
    return String(value ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "");
}

// Legacy name kept for backwards compatibility.
export const normalizeKey = normalizeId;

// Parsing, index-building, and file-reading helpers for the enrichment system.
// Extracted from enrichment.mjs (issue #465).
//
// These are pure functions that build the lookup index, resolve model ids
// against it, and read snapshot/manifest files from disk. They carry no fetch
// or caching logic — that stays in the orchestrator (enrichment.mjs).

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { normalizeKey } from "./normalize.mjs";

export function buildIndex(snapshot) {
    const models = snapshot?.models && typeof snapshot.models === "object" ? snapshot.models : {};
    const aliases = snapshot?.aliases && typeof snapshot.aliases === "object" ? snapshot.aliases : {};
    const keys = Object.keys(models);
    // Only the scored models matter for the benchmark fallback, and keeping that
    // list short keeps the family scan cheap.
    const benchKeys = keys.filter((key) => models[key]?.bench && Object.keys(models[key].bench).length);
    return { models, aliases, keys, benchKeys, generatedAt: snapshot?.meta?.generatedAt ?? null };
}

export function median(values) {
    const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
    if (!sorted.length) return null;
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Benchmark scores for a model the leaderboard does not score directly.
 *
 * The snapshot knows far more models than the public leaderboard measures, so a
 * model can be an exact hit for vendor and price yet carry no benchmark at all.
 * Rather than leave the panel blank, we look for scored variants of the same
 * family (the runtime names "deepseek-v4-flash" where the leaderboard measured
 * "deepseek-v4-flash-0424") and report the median across them. The caller marks
 * the result as an estimate, so a guess never passes for a measurement.
 *
 * Only narrower names are considered. A broader candidate would drag in a whole
 * product line, which says nothing about the specific model being scored.
 *
 * When no variant of the exact name is measured either, we widen one last step:
 * the same family minus its version digits ("gpt-5.6-luna" → "gpt-luna" matches
 * the measured "gpt-6-luna"). Leaderboards lag behind releases, and a
 * next-generation sibling is a far better guess than a blank card — but the
 * note says plainly that it is another generation, so nobody reads it as a
 * measurement of this model.
 */
export function lookupBench(index, modelId) {
    const bare = String(modelId ?? "").split("/").pop();
    const key = normalizeKey(bare);
    if (!key || key.length < 4) return null;

    const found = new Set();
    const aliased = index.aliases[key];
    if (aliased && index.models[aliased]?.bench) found.add(aliased);
    for (const candidate of index.benchKeys) {
        if (candidate === key) continue;
        if (candidate.startsWith(key)) found.add(candidate);
    }
    let crossGeneration = false;
    if (!found.size) {
        // Same codename, different version number: drop every digit and compare.
        // Short stripped keys ("gpt", "qwen") are skipped; they would match the
        // whole product line rather than one model family.
        const stripped = key.replace(/\d+/g, "");
        if (stripped.length >= 6) {
            for (const candidate of index.benchKeys) {
                if (candidate.replace(/\d+/g, "") === stripped) found.add(candidate);
            }
            crossGeneration = found.size > 0;
        }
    }
    const candidates = [...found];
    if (!candidates.length) return null;

    const entries = candidates.map((candidate) => index.models[candidate]).filter((entry) => entry?.bench);
    if (!entries.length) return null;

    const axes = new Set();
    entries.forEach((entry) => Object.keys(entry.bench).forEach((axis) => axes.add(axis)));
    const bench = {};
    axes.forEach((axis) => {
        const value = median(entries.map((entry) => entry.bench[axis]));
        if (value !== null) bench[axis] = Math.round(value * 10) / 10;
    });
    if (!Object.keys(bench).length) return null;

    return {
        bench,
        note: crossGeneration
            ? candidates.length === 1
              ? `Estimado a partir de ${entries[0].label || candidates[0]} (otra generación, misma familia)`
              : `Mediana de ${candidates.length} variantes de otra generación de la familia ${bare}`
            : candidates.length === 1
              ? `Estimado a partir de ${entries[0].label || candidates[0]}`
              : `Mediana de ${candidates.length} variantes de la familia ${bare}`,
    };
}

/**
 * Looks a runtime model id up in the snapshot.
 *
 * Exact match first. Failing that, a family match: the runtime often names a
 * family ("qwen3.6") where the snapshot only has sized variants
 * ("qwen3.6-27B"), so a unique-prefix match is still better than nothing — but
 * only the fields every candidate agrees on are trusted, so a family match can
 * supply a vendor but never a wrong price.
 */
export function lookupModel(index, modelId) {
    if (!index || !modelId) return null;
    const bare = String(modelId).split("/").pop();
    const key = normalizeKey(bare);
    if (!key) return null;

    if (index.models[key]) return { entry: index.models[key], match: "exact" };
    const aliased = index.aliases[key];
    if (aliased && index.models[aliased]) return { entry: index.models[aliased], match: "exact" };

    const narrower = [];
    const broader = [];
    for (const candidate of index.keys) {
        if (candidate === key || candidate.length < 4) continue;
        if (candidate.startsWith(key)) narrower.push(candidate);
        else if (key.startsWith(candidate)) broader.push(candidate);
    }
    const family = narrower.length ? narrower : broader;
    if (!family.length) return null;

    const entries = family.map((candidate) => index.models[candidate]).filter(Boolean);
    if (!entries.length) return null;

    const vendors = new Set(entries.map((entry) => entry.vendor).filter(Boolean));
    const tiers = new Set(entries.map((entry) => entry.tier).filter(Boolean));
    const blended = new Set(entries.map((entry) => entry.blendedCost).filter((v) => typeof v === "number"));

    const entry = { familyMatch: true, vendor: vendors.size === 1 ? [...vendors][0] : null };
    if (tiers.size === 1 && blended.size === 1) {
        entry.tier = [...tiers][0];
        entry.blendedCost = [...blended][0];
    }
    return { entry, match: "family" };
}

export async function readJson(file) {
    try {
        const text = await readFile(file, "utf8");
        return JSON.parse(text);
    } catch {
        return null;
    }
}

export const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * Reads a snapshot file together with the digest of its exact bytes, so the caller
 * can report which snapshot is in use (issue #292). Returns null when the file is
 * missing or unreadable, which is how a fresh machine reaches the bundled copy.
 */
export async function readSnapshotFile(file) {
    try {
        const text = await readFile(file, "utf8");
        const json = JSON.parse(text);
        return { json, sha256: sha256Hex(text), bytes: Buffer.byteLength(text) };
    } catch {
        return null;
    }
}

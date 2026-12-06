#!/usr/bin/env node
// Issue #400: field-level schema validation for data/models-enriched.json.
//
// build-data.mjs --verify checks packaging integrity and hashes (PR #390/#391),
// but a malformed model or field coming from an upstream source only surfaces
// later, in CI on the bot-authored PR (which the default GITHUB_TOKEN does not
// trigger). This validator runs inline in the refresh workflow BEFORE the
// snapshot is committed, so a broken snapshot never reaches review:
//
//   - meta: schema version, ISO timestamp, credential-free https sources,
//     numeric counts consistent with the actual model count.
//   - each model: required fields, numeric types for cost/tokens, known tier
//     domain, non-empty sources, no credential-bearing URLs in any string.
//   - aliases: map of slug -> non-empty slug string that exists as a model id.
//
// Usage: node scripts/validate-snapshot.mjs [path-to-models-enriched.json]
// Defaults to model-router/data/models-enriched.json. Exits non-zero and
// prints every violation when the snapshot is malformed.

import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_SNAPSHOT_PATH = resolve(repoRoot, "model-router", "data", "models-enriched.json");

const TIERS = new Set(["low", "medium", "high", "very_high"]);
// user:pass@ inside an authority of any URL: credentials must never ship in
// the snapshot, even if an upstream list is compromised or misconfigured.
// Not anchored: the URL may appear mid-string (labels, notices, sources).
const CREDENTIAL_URL = /[a-z][a-z0-9+.-]*:\/\/[^/\s]*:[^/\s]*@/i;

function isFiniteNumber(v) {
    return typeof v === "number" && Number.isFinite(v);
}

function checkNoCredentials(value, where, errors) {
    if (typeof value === "string" && CREDENTIAL_URL.test(value)) {
        errors.push(`${where}: URL with embedded credentials is not allowed (${value})`);
    }
}

// Validates a models-enriched.json document (plain object, as parsed by
// JSON.parse). Returns the array of violation messages; empty means valid.
export function validateSnapshot(doc) {
    const errors = [];
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
        return ["snapshot root must be a JSON object"];
    }

    // ---- meta ---------------------------------------------------------------
    const meta = doc.meta;
    if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
        errors.push("meta: missing or not an object");
    } else {
        if (meta.schema !== 1) errors.push(`meta.schema: expected 1, got ${JSON.stringify(meta.schema)}`);
        if (typeof meta.generatedAt !== "string" || Number.isNaN(Date.parse(meta.generatedAt))) {
            errors.push(`meta.generatedAt: expected ISO timestamp string, got ${JSON.stringify(meta.generatedAt)}`);
        }
        if (!Array.isArray(meta.sources) || meta.sources.length === 0) {
            errors.push("meta.sources: expected a non-empty array");
        } else {
            meta.sources.forEach((s, i) => {
                if (s === null || typeof s !== "object" || Array.isArray(s)) {
                    errors.push(`meta.sources[${i}]: expected an object`);
                    return;
                }
                if (typeof s.id !== "string" || !s.id) errors.push(`meta.sources[${i}].id: expected a non-empty string`);
                if (typeof s.url !== "string" || !/^https:\/\//.test(s.url)) {
                    errors.push(`meta.sources[${i}].url: expected an https URL`);
                } else {
                    checkNoCredentials(s.url, `meta.sources[${i}].url`, errors);
                }
            });
        }
        const counts = meta.counts;
        if (counts === null || typeof counts !== "object" || Array.isArray(counts)) {
            errors.push("meta.counts: missing or not an object");
        } else {
            for (const key of ["models", "withVendor", "withCost", "withBenchmarks", "withSpeed"]) {
                if (!isFiniteNumber(counts[key]) || counts[key] < 0) {
                    errors.push(`meta.counts.${key}: expected a non-negative number, got ${JSON.stringify(counts[key])}`);
                }
            }
        }
        if (typeof meta.notice !== "string" || !meta.notice) errors.push("meta.notice: expected a non-empty string");
        if (!Array.isArray(meta.tables) || meta.tables.some((t) => typeof t !== "string" || !t)) {
            errors.push("meta.tables: expected an array of non-empty strings");
        }
    }

    // ---- models -------------------------------------------------------------
    const models = doc.models;
    if (models === null || typeof models !== "object" || Array.isArray(models)) {
        errors.push("models: missing or not an object keyed by model id");
        return errors;
    }
    const modelIds = Object.keys(models);
    if (modelIds.length === 0) errors.push("models: snapshot contains no models");
    if (meta && meta.counts && typeof meta.counts.models === "number" && meta.counts.models !== modelIds.length) {
        errors.push(`meta.counts.models (${meta.counts.models}) does not match the actual model count (${modelIds.length})`);
    }

    const nullableNumber = (v) => v === null || isFiniteNumber(v);
    const nonNegativeNumber = (v) => v === null || (isFiniteNumber(v) && v >= 0);
    const plainObject = (v) => v === null || (typeof v === "object" && !Array.isArray(v));

    for (const [id, m] of Object.entries(models)) {
        const at = (field) => `models[${id}].${field}`;
        if (!id || id !== id.trim()) {
            errors.push(`models["${id}"]: empty or whitespace model id`);
        }
        if (m === null || typeof m !== "object" || Array.isArray(m)) {
            errors.push(`models[${id}]: expected an object`);
            continue;
        }
        if (typeof m.label !== "string" || !m.label.trim()) errors.push(at("label") + ": expected a non-empty string");
        if (typeof m.vendor !== "string" || !m.vendor.trim()) errors.push(at("vendor") + ": expected a non-empty string");
        if (m.family !== null && typeof m.family !== "string") errors.push(at("family") + ": expected a string or null");
        if (m.releaseDate !== null && (typeof m.releaseDate !== "string" || !/^\d{4}-\d{2}(-\d{2})?$/.test(m.releaseDate))) {
            errors.push(at("releaseDate") + ": expected YYYY-MM-DD (or YYYY-MM) or null");
        }

        // null cost is allowed (no pricing data upstream), but the field must
        // exist: a dropped key would slip through as undefined.
        if (!("cost" in m)) {
            errors.push(at("cost") + ": missing");
        } else if (m.cost === null) {
            // valid: no pricing data
        } else if (typeof m.cost !== "object" || Array.isArray(m.cost)) {
            errors.push(at("cost") + ": expected an object or null");
        } else {
            for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
                if (!(key in m.cost)) errors.push(`${at("cost")}.${key}: missing`);
                else if (!nonNegativeNumber(m.cost[key])) errors.push(`${at("cost")}.${key}: expected a non-negative number or null`);
            }
        }
        if (!nullableNumber(m.blendedCost) || (isFiniteNumber(m.blendedCost) && m.blendedCost < 0)) {
            errors.push(at("blendedCost") + ": expected a non-negative number or null");
        }
        if (m.tier !== null && !TIERS.has(m.tier)) errors.push(at("tier") + `: expected one of ${[...TIERS].join(", ")} or null`);
        if (m.reasoning !== null && typeof m.reasoning !== "boolean") errors.push(at("reasoning") + ": expected a boolean or null");
        if (m.effortOptions !== null && (!Array.isArray(m.effortOptions) || m.effortOptions.some((e) => typeof e !== "string" || !e))) {
            errors.push(at("effortOptions") + ": expected an array of non-empty strings or null");
        }
        if (m.context !== null && (!isFiniteNumber(m.context) || m.context < 0 || !Number.isInteger(m.context))) {
            errors.push(at("context") + ": expected a non-negative integer or null");
        }
        if (m.openWeights !== null && typeof m.openWeights !== "boolean") errors.push(at("openWeights") + ": expected a boolean or null");
        if (m.curated !== undefined && typeof m.curated !== "boolean") errors.push(at("curated") + ": expected a boolean when present");
        if (!plainObject(m.speed)) errors.push(at("speed") + ": expected an object or null");
        if (!nullableNumber(m.latencyS)) errors.push(at("latencyS") + ": expected a number or null");
        if (!plainObject(m.bench)) errors.push(at("bench") + ": expected an object or null");
        if (!plainObject(m.rank)) errors.push(at("rank") + ": expected an object or null");
        if (m.rawBenchmarks !== null && typeof m.rawBenchmarks !== "object") errors.push(at("rawBenchmarks") + ": expected an object or null");

        if (!Array.isArray(m.sources) || m.sources.length === 0 || m.sources.some((s) => typeof s !== "string" || !s.trim())) {
            errors.push(at("sources") + ": expected a non-empty array of non-empty strings");
        }

        // No string anywhere in the model may carry credentials.
        walkStrings(m, at(""), errors);
    }

    // ---- aliases ------------------------------------------------------------
    const aliases = doc.aliases;
    if (aliases === null || typeof aliases !== "object" || Array.isArray(aliases)) {
        errors.push("aliases: missing or not an object");
    } else {
        for (const [from, to] of Object.entries(aliases)) {
            if (typeof from !== "string" || !from.trim()) errors.push(`aliases["${from}"]: empty alias key`);
            if (typeof to !== "string" || !to.trim()) {
                errors.push(`aliases["${from}"]: expected a non-empty target string`);
            } else if (!Object.prototype.hasOwnProperty.call(models, to)) {
                // Issue #411: referential integrity — an alias must point at a
                // model that actually exists in the snapshot.
                errors.push(`aliases["${from}"]: target "${to}" not found in models`);
            }
        }
    }

    return errors;
}

function walkStrings(value, where, errors) {
    if (typeof value === "string") {
        checkNoCredentials(value, where, errors);
    } else if (Array.isArray(value)) {
        value.forEach((v, i) => walkStrings(v, `${where}[${i}]`, errors));
    } else if (value !== null && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) walkStrings(v, `${where}.${k}`, errors);
    }
}

export function validateSnapshotFile(filePath) {
    let doc;
    try {
        doc = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (error) {
        return [`cannot read snapshot ${filePath}: ${error.message}`];
    }
    return validateSnapshot(doc);
}

const isMain = process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
    const target = process.argv[2] ? resolve(process.cwd(), process.argv[2]) : DEFAULT_SNAPSHOT_PATH;
    const errors = validateSnapshotFile(target);
    if (errors.length) {
        console.error(`snapshot schema: FAIL (${errors.length} violation(s)) in ${target}`);
        for (const e of errors) console.error(` - ${e}`);
        process.exit(1);
    }
    const doc = JSON.parse(readFileSync(target, "utf8"));
    console.log(`snapshot schema: ok (${Object.keys(doc.models).length} models, ${Object.keys(doc.aliases).length} aliases)`);
}

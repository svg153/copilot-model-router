import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeId, normalizeKey } from "../normalize.mjs";
import { normalizeKey as normalizeKeyRuntime } from "../enrichment.mjs";
import { SNAPSHOT_FILE } from "../enrichment.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
// Issue #446 split the monolithic build script into scripts/build-data/*.mjs;
// the shared-normalizer guarantee now applies to the whole pipeline.
const BUILD_DATA_DIR = join(REPO_ROOT, "scripts", "build-data");

// Corpus: the kinds of ids that flow through both the runtime (enrichment.mjs)
// and the weekly build (scripts/build-data.mjs) — runtime ids, BYOK
// provider-qualified ids, leaderboard display names with separators and case,
// and ids that are already normalized.
const CORPUS = [
    "",
    "gpt-5.6-luna",
    "claude-opus-5.5",
    "deepseek-v4-flash",
    "GLM-5.3",
    "Kimi-K3",
    "qwen3.6",
    "gemini-4-neon",
    "openai/gpt-oss-20b",
    "Google Gemini 3.8 Flash",
    "DeepSeek V4 Flash 0424",
    "gpt_6_astra",
    "MAI-Code-2",
    "mistral-large@latest:v1",
    "42",
    "hy4-flash",
    "已 正常化", // CJK is stripped entirely
    "  spaced   out  ",
    "trailing-",
    "-leading",
    "a..b--c__d//e",
];

test("normalizeId lowercases and strips every non-alphanumeric character", () => {
    assert.equal(normalizeId("GPT-5.6-Luna"), "gpt56luna");
    assert.equal(normalizeId("Claude Opus 5.5"), "claudeopus55");
    assert.equal(normalizeId("deepseek_v4/flash"), "deepseekv4flash");
});

test("normalizeId is idempotent on already-normalized keys", () => {
    for (const raw of ["gpt56luna", "claudeopus55", "a", "12345", "a1b2c3"]) {
        assert.equal(normalizeId(raw), raw);
        assert.equal(normalizeId(normalizeId(raw)), normalizeId(raw));
    }
});

test("normalizeId handles empty, nullish and numeric inputs", () => {
    assert.equal(normalizeId(""), "");
    assert.equal(normalizeId(null), "");
    assert.equal(normalizeId(undefined), "");
    assert.equal(normalizeId(42), "42");
    assert.equal(normalizeId("!!!"), "");
    assert.equal(normalizeId("///"), "");
});

test("normalizeId strips separators regardless of position or repetition", () => {
    assert.equal(normalizeId("a..b--c__d//e"), "abcde");
    assert.equal(normalizeId("trailing-"), "trailing");
    assert.equal(normalizeId("-leading"), "leading");
    assert.equal(normalizeId("  spaced   out  "), "spacedout");
});

test("the runtime (enrichment.mjs) and the shared module agree on the whole corpus", () => {
    // Parity requirement from issue #81: both consumers must produce exactly
    // the same key for every id, or the snapshot join silently misses.
    assert.equal(normalizeKeyRuntime, normalizeKey, "enrichment re-exports the shared implementation");
    for (const raw of CORPUS) {
        assert.equal(
            normalizeKeyRuntime(raw),
            normalizeId(raw),
            `parity broken for ${JSON.stringify(raw)}`
        );
        assert.equal(normalizeKey, normalizeId);
    }
});

test("build-data pipeline consumes the shared module instead of redefining normalization", () => {
    // Issue #446: the build pipeline lives in scripts/build-data/*.mjs (plus the
    // thin orchestrator scripts/build-data.mjs). Whichever module normalizes ids
    // must import the shared normalizeId, and none may keep a local copy.
    const pipelineFiles = readdirSync(BUILD_DATA_DIR).filter((file) => file.endsWith(".mjs"));
    assert.ok(pipelineFiles.length > 0, "scripts/build-data/ has no pipeline modules");
    let importers = 0;
    for (const file of pipelineFiles) {
        const source = readFileSync(join(BUILD_DATA_DIR, file), "utf8");
        if (/import\s*{[^}]*normalizeId[^}]*}\s*from\s*["']\.\.\/\.\.\/model-router\/normalize\.mjs["']/.test(source)) {
            importers += 1;
        }
        assert.doesNotMatch(
            source,
            /const\s+normalizeId\s*=/,
            `scripts/build-data/${file} must not keep a local normalizeId implementation`
        );
    }
    assert.ok(importers > 0, "the build-data pipeline must import normalizeId from the shared module");
});

test("every golden snapshot key is a fixed point of the normalizer", () => {
    // The committed snapshot (322 models) is keyed by the normalized form;
    // re-normalizing any of its keys must be a no-op for both the build path
    // and the runtime path.
    const snapshot = JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8"));
    const keys = Object.keys(snapshot?.models ?? {});
    assert.ok(keys.length > 0, "snapshot has no models");
    for (const key of keys) {
        assert.equal(normalizeId(key), key, `build key not normalized: ${key}`);
        assert.equal(normalizeKeyRuntime(key), key, `runtime key not normalized: ${key}`);
        assert.equal(normalizeKey(key), key);
    }
});

test("lookupModel keys and build-data keys match on realistic ids", () => {
    // A runtime model id and a leaderboard row must reduce to the same key.
    const pairs = [
        ["deepseek-v4-flash", "DeepSeek V4 Flash"],
        ["claude-opus-5.5", "Claude Opus 5.5"],
        ["gpt-5.6-luna", "gpt-5.6-luna"],
        ["openai/gpt-oss-20b", "gpt-oss-20b"],
    ];
    for (const [runtimeId, leaderboardName] of pairs) {
        const runtimeKey = normalizeKeyRuntime(String(runtimeId).split("/").pop());
        const buildKey = normalizeId(leaderboardName.replace(/\s+/g, " ").trim());
        assert.equal(runtimeKey, buildKey, `join would miss: ${runtimeId} vs ${leaderboardName}`);
    }
});

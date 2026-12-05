// Builds data/models-enriched.json from public, key-free sources.
//
// The canvas needs three kinds of fact about a model that the runtime's own
// catalog does not report: who makes it, what it costs, and how good it is at
// the tasks the subagents do. None of that is available from one place, and
// none of it is available from an API that needs a key, so this script joins
// three sources that are free and continuously maintained upstream:
//
//   1. models.dev/api.json              -> vendor, price, reasoning, effort, context
//   2. jeinlee1991/chinese-llm-benchmark -> real per-capability benchmark scores
//   3. verseles/showdown                 -> output speed and time-to-first-token
//
// Run it with `node scripts/build-data.mjs`. The GitHub workflow
// .github/workflows/refresh-data.yml runs it weekly and commits the result, so
// an installed extension can just download the snapshot instead of doing any of
// this itself.

import { mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { preservePreviousTimestamp } from "./timestamps.mjs";
import { inferVendor } from "../model-router/vendor-hints.mjs";
import { normalizeId } from "../model-router/normalize.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
// Config-supplied output path is resolved to an absolute path against the repo
// root so a relative MODEL_ROUTER_DATA_OUT can never make the build write (or a
// later verify read) relative to an arbitrary cwd. Containment inside the repo
// is enforced by the build entry point (see main); --verify deliberately points
// OUT_FILE at throwaway dirs to exercise the missing-manifest path.
const OUT_FILE = resolve(REPO_ROOT, process.env.MODEL_ROUTER_DATA_OUT || join("model-router", "data", "models-enriched.json"));

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
// sha256 of every third-party payload downloaded during this run, keyed by URL.
const DOWNLOADS = new Map();

/**
 * True when `target` resolves to a location contained inside `baseDir` (the
 * directory itself counts as contained). Both sides are fully resolved first,
 * so an interior traversal such as `expected/foo/../../outside` normalises away
 * and is correctly reported as outside. The escape test uses the platform
 * separator (`..` + sep, or a bare `..`), never a bare `startsWith("..")`, so a
 * legitimate sibling entry literally named `..cache` is not misread as an
 * escape, and a path on another drive/root (an absolute `relative()` result on
 * Windows) is rejected too.
 */
export function isWithinDir(baseDir, target) {
    const rel = relative(resolve(baseDir), resolve(target));
    if (rel === "") return true;
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve a config-supplied path to an absolute path and fail loudly when it
 * escapes `baseDir`. Used for every input/ouput the caller can point at from
 * config so a hostile or mistyped path is rejected before any file I/O, with a
 * clear message and (via the entry-point catch) a non-zero exit code.
 */
export function resolveContained(unsafePath, baseDir, label) {
    const absolute = resolve(baseDir, unsafePath);
    if (!isWithinDir(baseDir, absolute)) {
        throw new Error(`${label} path escapes its expected directory: "${unsafePath}" (resolved to ${absolute})`);
    }
    return absolute;
}

/** Repo-root-relative posix path for manifest keys (absolute when outside). */
function manifestKey(filePath) {
    if (!isWithinDir(REPO_ROOT, filePath)) return filePath;
    return relative(REPO_ROOT, filePath).split("\\").join("/");
}

// Third-party raw sources are pinned to commit SHAs so a rebuild downloads
// byte-identical payloads and reproduces the manifest hashes. models.dev stays
// unpinned: it is a versioned API endpoint, not a raw file at a git ref.
// To bump a pin: get the upstream HEAD sha (gh api repos/<owner>/<repo>/commits/main --jq .sha),
// replace the SHA below, run `node scripts/build-data.mjs`, and commit the
// regenerated snapshot together with the new pin.
const JEINLEE_BASE =
    "https://raw.githubusercontent.com/jeinlee1991/chinese-llm-benchmark/cd9ce5a66dd37c84beec50ecd0777abc716ed7bc/";

const SOURCE_URLS = {
    modelsDev: "https://models.dev/api.json",
    showdown:
        "https://raw.githubusercontent.com/verseles/showdown/aba476b837e06609807a8ef0f1125262a360bdc9/data/showdown.json",
    jeinlee: JEINLEE_BASE,
};

// Provenance travels with the generated file: whoever copies only the JSON still
// gets the origin, the licence and what exactly was taken from each source.
const SOURCE_LICENSES = {
    modelsDev: {
        name: "models.dev",
        repository: "https://github.com/anomalyco/models.dev",
        license: "MIT",
        licenseUrl: "https://github.com/anomalyco/models.dev/blob/main/LICENSE",
        taken: "Vendor names, per-million-token prices, context size and capability flags.",
    },
    showdown: {
        name: "showdown",
        repository: "https://github.com/verseles/showdown",
        license: "AGPL-3.0",
        licenseUrl: "https://github.com/verseles/showdown/blob/main/LICENSE",
        taken: "Numeric throughput and time-to-first-token measurements only. No code, no text.",
    },
    jeinlee: {
        name: "chinese-llm-benchmark",
        repository: "https://github.com/jeinlee1991/chinese-llm-benchmark",
        license: "No licence declared",
        licenseUrl: "https://github.com/jeinlee1991/chinese-llm-benchmark",
        taken: "Numeric benchmark scores only. No code, no text, no table layout.",
    },
};

const log = (...args) => console.log(...args);

// The benchmark repo publishes one markdown table per capability. `reasonmodel`
// is the broad one (a total plus per-domain columns); the rest are single
// capability tables that also carry latency, token spend and cost per 1000
// calls. Values are the capability names the canvas reasons about.
const JEINLEE_TABLES = {
    "leaderboard/reasonmodel.md": null, // multi-column, handled specially
    "leaderboard/coding.md": "coding",
    "leaderboard/livecodebench.md": "liveCodeBench",
    "leaderboard/TAU.md": "tau",
    "leaderboard/Terminal-Bench-2.0.md": "terminal",
    "leaderboard/agent与工具调用.md": "agent",
};

// Columns of leaderboard/reasonmodel.md, mapped to capability keys.
const REASONMODEL_COLUMNS = {
    总分: "total",
    教育: "education",
    医疗与心理健康: "medical",
    金融: "finance",
    法律与行政公务: "law",
    推理与数学计算: "reasoning",
    语言与指令遵从: "language",
    "agent与工具调用": "agent",
    coding: "coding",
};

// Vendor names as the benchmark repo writes them. It is a Chinese project, so
// the same company appears under an ASCII id in some tables and a Chinese name
// in others; both have to land on one display name.
const VENDOR_NAMES = {
    anthropic: "Anthropic",
    openai: "OpenAI",
    google: "Google",
    xai: "xAI",
    meta: "Meta",
    mistral: "Mistral",
    minimax: "MiniMax",
    cohere: "Cohere",
    nvidia: "NVIDIA",
    microsoft: "Microsoft",
    amazon: "Amazon",
    databricks: "Databricks",
    ai21: "AI21",
    deepseek: "DeepSeek",
    zai: "Z.ai",
    zhipu: "Z.ai",
    alibaba: "Alibaba",
    moonshot: "Moonshot AI",
    moonshotai: "Moonshot AI",
    xiaomi: "Xiaomi",
    tencent: "Tencent",
    bytedance: "ByteDance",
    baidu: "Baidu",
    iflytek: "iFlytek",
    sensetime: "SenseTime",
    meituan: "Meituan",
    stepfun: "StepFun",
    "01ai": "01.AI",
    baichuan: "Baichuan",
    modelbest: "ModelBest",
    阿里巴巴: "Alibaba",
    深度求索: "DeepSeek",
    月之暗面: "Moonshot AI",
    智谱: "Z.ai",
    小米: "Xiaomi",
    腾讯: "Tencent",
    字节跳动: "ByteDance",
    豆包: "ByteDance",
    百度: "Baidu",
    科大讯飞: "iFlytek",
    商汤: "SenseTime",
    美团: "Meituan",
    阶跃星辰: "StepFun",
    零一万物: "01.AI",
    百川智能: "Baichuan",
    面壁智能: "ModelBest",
    微软: "Microsoft",
    英伟达: "NVIDIA",
    亚马逊: "Amazon",
};

// models.dev provider id -> the company that actually makes the model. Used to
// pick the authoritative entry when a model is resold by dozens of gateways.
const PROVIDER_VENDOR = {
    anthropic: "Anthropic",
    openai: "OpenAI",
    google: "Google",
    "google-vertex": "Google",
    "google-vertex-anthropic": "Anthropic",
    xai: "xAI",
    deepseek: "DeepSeek",
    zai: "Z.ai",
    zhipuai: "Z.ai",
    alibaba: "Alibaba",
    "alibaba-cn": "Alibaba",
    moonshotai: "Moonshot AI",
    "moonshotai-cn": "Moonshot AI",
    xiaomi: "Xiaomi",
    "xiaomi-token-plan-cn": "Xiaomi",
    "xiaomi-token-plan-ams": "Xiaomi",
    "xiaomi-token-plan-sgp": "Xiaomi",
    minimax: "MiniMax",
    "minimax-cn": "MiniMax",
    meta: "Meta",
    "meta-llama": "Meta",
    mistral: "Mistral",
    cohere: "Cohere",
    amazon: "Amazon",
    "amazon-bedrock": "Amazon",
    microsoft: "Microsoft",
    azure: "Microsoft",
    "azure-cognitive-services": "Microsoft",
    "github-copilot": "Microsoft",
    nvidia: "NVIDIA",
    perplexity: "Perplexity",
    ai21: "AI21",
    stepfun: "StepFun",
    "stepfun-ai": "StepFun",
    baidu: "Baidu",
    qianfan: "Baidu",
    tencent: "Tencent",
    volcengine: "ByteDance",
    bytedance: "ByteDance",
    iflytek: "iFlytek",
    sensetime: "SenseTime",
    meituan: "Meituan",
};

// Regional and plan-specific provider ids carry the same models; prefer the
// global one so the cost figures are not a regional reseller's markup.
function providerRank(id) {
    let rank = 0;
    if (/-cn$|-sgp$|-ams$/.test(id)) rank += 2;
    if (/token-plan|coding-plan|plan-/.test(id)) rank += 3;
    return rank;
}

// Vendor inference lives in model-router/vendor-hints.mjs (single source of
// truth shared with the runtime enrichment). Importing model-router from the
// build script is fine: the dependency only runs one way.
// Id normalization lives in model-router/normalize.mjs so runtime and build
// agree exactly (issue #81).

function vendorFor(id) {
    return inferVendor(id);
}

function canonicalVendor(raw) {
    if (typeof raw !== "string" && typeof raw !== "number") return null;
    const trimmed = String(raw).trim();
    if (!trimmed || /^(nan|null|undefined|n\/?a|--?)$/i.test(trimmed)) return null;
    const key = trimmed.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
    return VENDOR_NAMES[key] || VENDOR_NAMES[trimmed] || trimmed;
}

/** "76.3%" -> 76.3, "/" -> null, "" -> null. */
function parseScore(value) {
    const match = String(value ?? "").match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
}

async function fetchText(url) {
    const response = await fetch(url, { headers: { "user-agent": "copilot-model-router" } });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
    const text = await response.text();
    DOWNLOADS.set(url, sha256(text));
    return text;
}

/**
 * Issue #334: the only unguarded JSON.parse left in the data pipeline parsed an
 * untrusted upstream response bare: a CDN HTML error page surfaced as a context
 * -less SyntaxError in the weekly refresh log, and a scalar document (`null`,
 * `42`) sailed through to the collectors, which crashed later on Object.values
 * of null. Reject at the boundary instead, naming the URL that produced the bad
 * body, and require an object/array like every caller assumes.
 */
export async function fetchJson(url) {
    const text = await fetchText(url);
    let payload;
    try {
        payload = JSON.parse(text);
    } catch (error) {
        throw new Error(`invalid JSON from ${url}: ${error.message}`);
    }
    if (payload === null || typeof payload !== "object") {
        throw new Error(`unexpected JSON from ${url}: expected an object or array, got ${payload === null ? "null" : typeof payload}`);
    }
    return payload;
}

/** Splits a GitHub-flavoured markdown table into headers plus cell rows. */
function parseMarkdownTable(text) {
    const lines = String(text)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("|"));
    if (lines.length < 2) return null;
    const split = (line) =>
        line
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((cell) => cell.trim());
    const headers = split(lines[0]);
    const rows = lines
        .slice(1)
        .filter((line) => !/^\|[\s:|-]+\|$/.test(line))
        .map(split)
        .filter((cells) => cells.length >= headers.length - 2);
    return { headers, rows };
}

const columnIndex = (headers, ...needles) =>
    headers.findIndex((header) => needles.some((needle) => header.includes(needle)));

// Every benchmark row is keyed by the same normalized id the canvas looks up
// with, so a runtime id and a benchmark id only have to agree once, here.
function recordFor(index, rawName) {
    const cleaned = String(rawName ?? "")
        .replace(/\((?:new|新)\)/gi, "")
        .replace(/\s+/g, " ")
        .trim();
    const key = normalizeId(cleaned);
    if (!key) return null;
    let record = index.get(key);
    if (!record) {
        record = { id: key, label: cleaned, vendor: null, bench: {}, rank: {} };
        index.set(key, record);
    }
    return record;
}

async function collectBenchmarks() {
    const index = new Map();
    const fetched = [];

    for (const [path, capability] of Object.entries(JEINLEE_TABLES)) {
        let table;
        try {
            table = parseMarkdownTable(await fetchText(JEINLEE_BASE + encodeURI(path)));
        } catch (error) {
            log(`  ! ${path}: ${error.message}`);
            continue;
        }
        if (!table) {
            log(`  ! ${path}: no table found`);
            continue;
        }
        fetched.push(path);

        const vendorCol = columnIndex(table.headers, "机构", "厂商");
        const modelCol = columnIndex(table.headers, "大模型", "模型");
        const rankCol = columnIndex(table.headers, "排名");
        if (modelCol < 0) continue;

        // Multi-column table (reasonmodel): one row carries every capability.
        if (capability === null) {
            const scoreCols = Object.entries(REASONMODEL_COLUMNS)
                .map(([header, key]) => [columnIndex(table.headers, header), key])
                .filter(([col]) => col >= 0);
            const timeCol = columnIndex(table.headers, "平均耗时");
            const costCol = columnIndex(table.headers, "输出价格");
            for (const cells of table.rows) {
                const record = recordFor(index, cells[modelCol]);
                if (!record) continue;
                record.vendor = canonicalVendor(cells[vendorCol]) || record.vendor;
                for (const [col, key] of scoreCols) {
                    const score = parseScore(cells[col]);
                    if (score !== null) record.bench[key] = score;
                }
                const rank = parseScore(cells[rankCol]);
                if (rank !== null) record.rank.total = rank;
                const price = parseScore(cells[costCol]);
                if (price !== null) record.outputPriceCny = price;
                const seconds = parseScore(cells[timeCol]);
                if (seconds !== null) record.latencyS = seconds;
            }
            continue;
        }

        // Single-capability table: the score column is the one carrying 准确率.
        const scoreCol = columnIndex(table.headers, "准确率", "分数", "得分");
        if (scoreCol < 0) continue;
        const timeCol = columnIndex(table.headers, "平均耗时");
        const tokenCol = columnIndex(table.headers, "平均消耗token");
        const costCol = columnIndex(table.headers, "花费/千次");
        for (const cells of table.rows) {
            const record = recordFor(index, cells[modelCol]);
            if (!record) continue;
            record.vendor = canonicalVendor(cells[vendorCol]) || record.vendor;
            const score = parseScore(cells[scoreCol]);
            if (score !== null) record.bench[capability] = score;
            const rank = parseScore(cells[rankCol]);
            if (rank !== null) record.rank[capability] = rank;
            const seconds = parseScore(cells[timeCol]);
            if (seconds !== null) record.latencyS = seconds;
            const tokens = parseScore(cells[tokenCol]);
            if (tokens !== null) record.avgTokens = tokens;
            const cost = parseScore(cells[costCol]);
            if (cost !== null) record.costPer1kCny = cost;
        }
    }

    log(`  jeinlee1991: ${index.size} models from ${fetched.length}/${Object.keys(JEINLEE_TABLES).length} tables`);
    return { index, fetched };
}

async function collectModelsDev() {
    const index = new Map();
    const payload = await fetchJson(SOURCE_URLS.modelsDev);
    let scanned = 0;

    for (const provider of Object.values(payload).sort((a, b) => providerRank(a.id) - providerRank(b.id))) {
        if (!provider || typeof provider !== "object") continue;
        const origin = PROVIDER_VENDOR[provider.id];
        if (!origin) continue;
        for (const model of Object.values(provider.models || {})) {
            if (!model?.id) continue;
            const key = normalizeId(String(model.id).split("/").pop());
            if (!key) continue;
            scanned += 1;

            // models.dev aggregates thousands of models across every gateway and
            // reseller. Keep only the entry published by the company that
            // actually makes the model, so the price and context window come
            // from the authoritative source instead of a marked-up middleman.
            if (index.has(key)) continue;
            if (vendorFor(key) !== origin) continue;

            const effort = (model.reasoning_options || []).find((option) => option?.type === "effort");
            index.set(key, {
                id: key,
                label: model.name || model.id,
                vendor: origin,
                family: model.family || null,
                releaseDate: model.release_date || null,
                cost: model.cost
                    ? {
                          input: model.cost.input ?? null,
                          output: model.cost.output ?? null,
                          cacheRead: model.cost.cache_read ?? null,
                          cacheWrite: model.cost.cache_write ?? null,
                      }
                    : null,
                reasoning: model.reasoning === true,
                effortOptions: effort?.values || null,
                context: model.limit?.context ?? null,
                openWeights: model.open_weights === true,
            });
        }
    }
    log(`  models.dev: ${scanned} entries scanned, ${index.size} unique ids kept`);
    return index;
}

async function collectShowdown() {
    const index = new Map();
    const payload = await fetchJson(SOURCE_URLS.showdown);
    const models = Array.isArray(payload) ? payload : payload.models || [];
    for (const model of models) {
        const key = normalizeId(model?.id);
        if (!key) continue;
        const picked = {};
        for (const [name, value] of Object.entries(model.benchmark_scores || {})) {
            if (typeof value === "number") picked[name] = value;
        }
        index.set(key, {
            id: key,
            label: model.name || model.id,
            vendor: canonicalVendor(model.provider) || vendorFor(key),
            releaseDate: model.release_date || null,
            cost: model.pricing
                ? {
                      input: model.pricing.input_per_1m ?? null,
                      output: model.pricing.output_per_1m ?? null,
                      cacheRead: null,
                      cacheWrite: null,
                  }
                : null,
            speed: model.performance
                ? {
                      outputTps: model.performance.output_speed_tps ?? null,
                      ttftMs: model.performance.latency_ttft_ms ?? null,
                  }
                : null,
            rawBenchmarks: Object.keys(picked).length ? picked : null,
        });
    }
    log(`  showdown: ${index.size} entries`);
    return index;
}

/** Blended USD per million tokens, used to infer a price tier. */
function blendedCost(cost) {
    if (!cost) return null;
    const input = typeof cost.input === "number" ? cost.input : null;
    const output = typeof cost.output === "number" ? cost.output : null;
    if (input === null && output === null) return null;
    if (input === null) return output;
    if (output === null) return input;
    // Real traffic is input-heavy, so weight input higher than output.
    return input * 0.75 + output * 0.25;
}

// Price tier from real per-token cost. A bring-your-own-key model has no price
// category from the runtime, so this is what gives it a comparable tier instead
// of an opaque "byok" label.
function tierForCost(cost) {
    const blended = blendedCost(cost);
    if (blended === null) return null;
    if (blended < 0.5) return "low";
    if (blended < 3) return "medium";
    if (blended < 15) return "high";
    return "very_high";
}

// Copilot-exclusive model ids that none of the upstream sources (models.dev,
// showdown, benchmarks) carry. Only verifiable fields are allowed here: a
// display label and the manufacturer. Benchmarks, prices, context windows and
// effort options must NEVER be invented for a curated entry — the card keeps
// saying "sin datos" for numbers but shows the correct vendor (issue #62).
const CURATED_OVERRIDES = {
    maicode11flash: { label: "MAI Code 1.1 Flash", vendor: "Microsoft" },
    maicode2: { label: "MAI Code 2", vendor: "Microsoft" },
    hydrafusion: { label: "HydraFusion", vendor: "Microsoft" },
    hydrafusionmax: { label: "HydraFusion Max", vendor: "Microsoft" },
    hy4flash: { label: "Hy4 Flash", vendor: "Tencent" },
    qwen36: { label: "Qwen 3.6", vendor: "Alibaba" },
    gemma4: { label: "Gemma 4", vendor: "Google" },
};

function merge({ modelsDev, showdown, benchmarks }) {
    const ids = new Set([...modelsDev.keys(), ...showdown.keys(), ...benchmarks.keys()]);
    const models = {};

    for (const id of ids) {
        const meta = modelsDev.get(id);
        const speedEntry = showdown.get(id);
        const bench = benchmarks.get(id);
        const sources = [];
        if (meta) sources.push("models.dev");
        if (speedEntry) sources.push("showdown");
        if (bench) sources.push("jeinlee1991");

        const cost = meta?.cost || speedEntry?.cost || null;
        const blended = blendedCost(cost);

        models[id] = {
            label: bench?.label || meta?.label || speedEntry?.label || id,
            vendor: meta?.vendor || speedEntry?.vendor || bench?.vendor || vendorFor(id) || null,
            family: meta?.family || null,
            releaseDate: meta?.releaseDate || speedEntry?.releaseDate || null,
            cost,
            blendedCost: blended === null ? null : Number(blended.toFixed(4)),
            tier: tierForCost(cost),
            reasoning: meta?.reasoning ?? null,
            effortOptions: meta?.effortOptions || null,
            context: meta?.context ?? null,
            openWeights: meta?.openWeights ?? null,
            speed: speedEntry?.speed || null,
            latencyS: bench?.latencyS ?? null,
            avgTokens: bench?.avgTokens ?? null,
            costPer1kCny: bench?.costPer1kCny ?? null,
            outputPriceCny: bench?.outputPriceCny ?? null,
            bench: bench && Object.keys(bench.bench).length ? bench.bench : null,
            rank: bench && Object.keys(bench.rank).length ? bench.rank : null,
            rawBenchmarks: speedEntry?.rawBenchmarks || null,
            sources,
        };
    }

    // Curated entries for runtime-only ids: injected before the drop filter so
    // they survive even with no numeric data (they carry a vendor).
    for (const [id, curated] of Object.entries(CURATED_OVERRIDES)) {
        if (models[id]) continue;
        models[id] = {
            label: curated.label,
            vendor: curated.vendor,
            family: null,
            releaseDate: null,
            cost: null,
            blendedCost: null,
            tier: null,
            reasoning: null,
            effortOptions: null,
            context: null,
            openWeights: null,
            speed: null,
            latencyS: null,
            avgTokens: null,
            costPer1kCny: null,
            outputPriceCny: null,
            bench: null,
            rank: null,
            rawBenchmarks: null,
            sources: ["curated"],
            curated: true,
        };
    }

    // Drop entries that carry nothing the canvas can show.
    for (const [id, model] of Object.entries(models)) {
        const useful =
            model.vendor || model.cost || model.bench || model.rawBenchmarks || model.speed?.outputTps || model.context;
        if (!useful) delete models[id];
    }

    // Extra spellings that normalize to an existing key, so a runtime id written
    // differently (`deepseek-v4-flash` vs `deepseekv4flash`) still resolves.
    const aliases = {};
    for (const [id, model] of Object.entries(models)) {
        for (const name of new Set([model.label, id])) {
            const alias = normalizeId(name);
            if (alias && alias !== id && !models[alias]) aliases[alias] = id;
        }
    }

    return { models, aliases };
}

async function main() {
    // Config gate: the build writes its snapshot/manifest/pin under the repo, so
    // the (possibly caller-supplied) output directory must stay inside REPO_ROOT.
    // Fail before any network I/O with a clear message and non-zero exit.
    if (!isWithinDir(REPO_ROOT, OUT_FILE)) {
        throw new Error(
            `MODEL_ROUTER_DATA_OUT must stay inside the repo root: "${process.env.MODEL_ROUTER_DATA_OUT}" ` +
                `resolves to ${OUT_FILE}`
        );
    }
    log("Collecting sources…");
    const results = {};

    for (const [name, run] of [
        ["modelsDev", collectModelsDev],
        ["showdown", collectShowdown],
        ["benchmarks", collectBenchmarks],
    ]) {
        try {
            results[name] = await run();
        } catch (error) {
            log(`  ! ${name} failed: ${error.message}`);
            results[name] = name === "benchmarks" ? { index: new Map(), fetched: [] } : new Map();
        }
    }

    const { models, aliases } = merge({
        modelsDev: results.modelsDev,
        showdown: results.showdown,
        benchmarks: results.benchmarks.index,
    });

    const all = Object.values(models);
    const counts = {
        models: all.length,
        withVendor: all.filter((model) => model.vendor).length,
        withCost: all.filter((model) => model.cost).length,
        withBenchmarks: all.filter((model) => model.bench).length,
        withSpeed: all.filter((model) => model.speed?.outputTps).length,
    };

    const payload = {
        meta: {
            schema: 1,
            generatedAt: new Date().toISOString(),
            sources: Object.entries(SOURCE_URLS).map(([id, url]) => ({ id, url })),
            licenses: Object.fromEntries(
                Object.entries(SOURCE_LICENSES).map(([id, info]) => [id, { ...info, url: SOURCE_URLS[id] }]),
            ),
            notice:
                "Numeric facts only, reproduced with attribution. No source code, prose, table layout or " +
                "creative arrangement is copied, and no upstream file is redistributed. Each source keeps " +
                "all of its rights; see meta.licenses. This file is a derived compilation with its own " +
                "structure, built by scripts/build-data.mjs.",
            tables: results.benchmarks.fetched,
            counts,
        },
        models,
        aliases,
    };

    await mkdir(dirname(OUT_FILE), { recursive: true });

    // Keep the file byte-identical when only the timestamp moved, so the
    // scheduled workflow does not commit an empty refresh every week.
    try {
        const previous = JSON.parse(await readFile(OUT_FILE, "utf8"));
        if (preservePreviousTimestamp(payload, previous, ["meta", "generatedAt"])) {
            log("  no upstream change; keeping the previous timestamp");
        }
    } catch {
        // No previous snapshot, or it is unreadable: write a fresh one.
    }

    const json = JSON.stringify(payload);
    await writeFile(OUT_FILE, json + "\n", "utf8");

    // Integrity manifest: SHA-256 of the generated snapshot, of every vendored
    // third-party file shipped in the repo, and of every payload downloaded
    // from upstream this run. Verify later with: node scripts/build-data.mjs --verify
    const artifacts = {
        [manifestKey(OUT_FILE)]: { sha256: sha256(json + "\n"), bytes: Buffer.byteLength(json + "\n") },
    };
    const vendorDir = join(REPO_ROOT, "model-router", "vendor");
    for (const name of (await readdir(vendorDir)).filter((n) => n.endsWith(".js")).sort()) {
        const file = join(vendorDir, name);
        const buf = await readFile(file);
        artifacts[manifestKey(file)] = { sha256: sha256(buf), bytes: buf.length };
    }
    const manifest = {
        schema: 1,
        generatedAt: new Date().toISOString(),
        algorithm: "sha256",
        artifacts,
        sources: Object.fromEntries([...DOWNLOADS].map(([url, digest]) => [url, { sha256: digest }])),
    };
    const manifestFile = join(dirname(OUT_FILE), "manifest.json");
    // Same rule as the snapshot: when nothing substantive changed, keep the
    // previous manifest timestamp so an unchanged build writes zero bytes of
    // diff and the refresh workflow has nothing to open a PR for.
    try {
        const previousManifest = JSON.parse(await readFile(manifestFile, "utf8"));
        if (preservePreviousTimestamp(manifest, previousManifest, ["generatedAt"])) {
            log("  no upstream change; keeping the previous manifest timestamp");
        }
    } catch {
        // No previous manifest, or it is unreadable: write a fresh one.
    }
    const manifestText = JSON.stringify(manifest, null, 2) + "\n";
    await writeFile(manifestFile, manifestText, "utf8");

    // Issue #277: break the snapshot+manifest TOFU pair. #218 verifies the served
    // snapshot against the SHA the manifest declares, but that manifest is fetched
    // over the SAME mutable main channel, so a bad push that controls main can
    // rewrite both sides of the check. The fix is a pinned reference that does not
    // travel over the mutable channel: here we record the manifest's own SHA-256 in
    // a separate reviewed file that ships inside the extension package. At runtime
    // the fetched manifest must hash to this value before its snapshot digest is
    // trusted (see enrichment.mjs fetchVerifiedSnapshot). A legitimate refresh
    // regenerates the manifest AND this pin together in the same reviewed PR, so the
    // pin is deterministic from the manifest bytes and carries no timestamp of its
    // own — an unchanged build writes zero bytes of diff, exactly like the manifest.
    const pinFile = join(dirname(OUT_FILE), "manifest.pin.json");
    const pin = {
        schema: 1,
        algorithm: "sha256",
        target: manifestKey(manifestFile),
        sha256: sha256(manifestText),
    };
    await writeFile(pinFile, JSON.stringify(pin, null, 2) + "\n", "utf8");

    log("");
    log(`Wrote ${OUT_FILE}`);
    log(`  manifest: ${manifestFile} (${Object.keys(artifacts).length} artifacts, ${DOWNLOADS.size} downloads)`);
    log(`  manifest pin: ${pinFile} (${pin.sha256.slice(0, 12)}…)`);
    log(`  ${counts.models} models · ${counts.withVendor} vendor · ${counts.withCost} cost · ${counts.withBenchmarks} benchmarks · ${counts.withSpeed} speed`);
    log(`  ${(json.length / 1024).toFixed(0)} KB`);
}

async function verifyManifest() {
    const manifestFile = join(dirname(OUT_FILE), "manifest.json");
    let manifest;
    try {
        manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    } catch {
        log(`FAIL cannot read manifest at ${manifestFile}`);
        process.exit(2);
    }
    let bad = 0;
    for (const [key, info] of Object.entries(manifest.artifacts)) {
        // Manifest keys are untrusted input (the manifest ships over the same
        // mutable channel as the snapshot): a key must not name a path outside
        // the repo root, or --verify would hash arbitrary files off-disk.
        const file = isAbsolute(key) ? key : join(REPO_ROOT, key);
        if (!isWithinDir(REPO_ROOT, file)) {
            bad++;
            log(`  FAIL ${key} (resolves outside the repo root; not read)`);
            continue;
        }
        let digest = null;
        try {
            digest = sha256(await readFile(file));
        } catch {
            // missing file counts as a failure below
        }
        const ok = digest === info.sha256;
        if (!ok) bad++;
        log(`  ${ok ? "OK  " : "FAIL"} ${key}`);
    }
    log(bad ? `${bad} artifact(s) do not match the manifest.` : `All ${Object.keys(manifest.artifacts).length} artifacts match.`);

    // Issue #277: the manifest pin must agree with the manifest bytes, otherwise the
    // runtime would reject every legitimate fetch (or, worse, pin a stale digest).
    const pinFile = join(dirname(OUT_FILE), "manifest.pin.json");
    let pin = null;
    try {
        pin = JSON.parse(await readFile(pinFile, "utf8"));
    } catch {
        log(`FAIL cannot read manifest pin at ${pinFile}`);
        process.exit(2);
    }
    let manifestDigest = null;
    try {
        manifestDigest = sha256(await readFile(manifestFile));
    } catch {
        // unreadable manifest counts as a failure below
    }
    const pinOk = manifestDigest !== null && manifestDigest === pin?.sha256;
    if (!pinOk) bad++;
    log(`  ${pinOk ? "OK  " : "FAIL"} manifest pin ${pin?.sha256 ?? "(none)"} vs ${manifestDigest ?? "(unreadable)"}`);

    process.exit(bad ? 1 : 0);
}

// Issue #334: run only as the entry point so the guards above can be unit-
// tested via import without triggering a live build.
const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
    try {
        if (process.argv.includes("--verify")) {
            await verifyManifest();
        } else {
            await main();
        }
    } catch (error) {
        log(`ERROR ${error.message}`);
        process.exit(1);
    }
}

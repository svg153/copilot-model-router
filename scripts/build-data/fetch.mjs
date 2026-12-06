// Fetching and parsing of third-party sources (issue #446 split).
//
// Reads from models.dev, showdown, and jeinlee1991/chinese-llm-benchmark.
// Each collector function returns a `Map` (or {index, fetched} for benchmarks)
// keyed by the normalized model id. Errors are swallowed by the orchestrator's
// try/catch loop so one dead source does not abort the whole build.

import { normalizeId } from "../../model-router/normalize.mjs";
import { SOURCE_URLS, JEINLEE_BASE, JEINLEE_TABLES, REASONMODEL_COLUMNS, PROVIDER_VENDOR } from "./constants.mjs";
import { vendorFor, canonicalVendor, providerRank, parseScore } from "./helpers.mjs";
import { sha256, DOWNLOADS, log } from "./context.mjs";

// Issue #334: the only unguarded JSON.parse left in the data pipeline parsed an
// untrusted upstream response bare: a CDN HTML error page surfaced as a context-
// less SyntaxError in the weekly refresh log, and a scalar document (`null`,
// `42`) sailed through to the collectors, which crashed later on Object.values
// of null. Reject at the boundary instead, naming the URL that produced the bad
// body, and require an object/array like every caller assumes.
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

async function fetchText(url) {
    const response = await fetch(url, { headers: { "user-agent": "copilot-model-router" } });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
    const text = await response.text();
    DOWNLOADS.set(url, sha256(text));
    return text;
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

export async function collectBenchmarks() {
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

export async function collectModelsDev() {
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

export async function collectShowdown() {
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

/**
 * Run all collectors with error handling.
 * One dead source does not abort the build.
 * Returns { modelsDev, showdown, benchmarks: {index, fetched} }.
 */
export async function collectAll() {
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
    return results;
}

/**
 * Single source of truth for inferring a model's manufacturer (vendor) from
 * its identifier. Shared by the runtime enrichment (model-router/enrichment.mjs)
 * and the snapshot build (scripts/build-data.mjs) so the two can never diverge.
 *
 * Matching is anchored at segment level: the id is split on non-alphanumeric
 * separators and each hint is matched as a *prefix of a segment*. This avoids
 * the false positives of the old unanchored substring matching, where e.g.
 * "dolphin-7b" resolved to Microsoft (via "phi" inside "dolphin") or
 * "domain-llm" to Microsoft (via "mai" inside "domain").
 *
 * Hints are last-resort only: the runtime and the snapshot take precedence
 * (see applyEnrichment in enrichment.mjs).
 */

/** [segment-prefix, vendor] pairs. Order matters within a segment: first hit wins. */
export const VENDOR_HINTS = Object.freeze([
    // Anthropic
    ["claude", "Anthropic"],
    ["anthropic", "Anthropic"],
    ["opus", "Anthropic"],
    ["sonnet", "Anthropic"],
    ["haiku", "Anthropic"],
    // OpenAI
    ["chatgpt", "OpenAI"],
    ["gpt", "OpenAI"],
    ["codex", "OpenAI"],
    ["davinci", "OpenAI"],
    ["openai", "OpenAI"],
    ["o1", "OpenAI"],
    ["o2", "OpenAI"],
    ["o3", "OpenAI"],
    ["o4", "OpenAI"],
    ["o5", "OpenAI"],
    ["o6", "OpenAI"],
    ["o7", "OpenAI"],
    ["o8", "OpenAI"],
    ["o9", "OpenAI"],
    // Google
    ["gemini", "Google"],
    ["gemma", "Google"],
    ["palm", "Google"],
    // xAI
    ["grok", "xAI"],
    // DeepSeek
    ["deepseek", "DeepSeek"],
    // Z.ai
    ["chatglm", "Z.ai"],
    ["glm", "Z.ai"],
    // Alibaba
    ["qwen", "Alibaba"],
    ["qwq", "Alibaba"],
    ["qvq", "Alibaba"],
    // Moonshot AI
    ["moonshot", "Moonshot AI"],
    ["kimi", "Moonshot AI"],
    // Xiaomi
    ["mimo", "Xiaomi"],
    // MiniMax
    ["minimax", "MiniMax"],
    ["abab", "MiniMax"],
    // Meta
    ["llama", "Meta"],
    // Mistral
    ["mistral", "Mistral"],
    ["mixtral", "Mistral"],
    ["codestral", "Mistral"],
    ["magistral", "Mistral"],
    ["devstral", "Mistral"],
    ["pixtral", "Mistral"],
    // Cohere
    ["command", "Cohere"],
    // Microsoft
    ["phi", "Microsoft"],
    ["mai", "Microsoft"],
    // Baidu
    ["ernie", "Baidu"],
    // Tencent
    ["hunyuan", "Tencent"],
    ["hy1", "Tencent"],
    ["hy2", "Tencent"],
    ["hy3", "Tencent"],
    ["hy4", "Tencent"],
    ["hy5", "Tencent"],
    ["hy6", "Tencent"],
    ["hy7", "Tencent"],
    ["hy8", "Tencent"],
    ["hy9", "Tencent"],
    // ByteDance
    ["doubao", "ByteDance"],
    ["seed", "ByteDance"],
    // StepFun
    ["step", "StepFun"],
    // Meituan
    ["longcat", "Meituan"],
    // Amazon
    ["nova", "Amazon"],
    // Perplexity
    ["sonar", "Perplexity"],
    // AI21
    ["jamba", "AI21"],
    // NVIDIA
    ["nemotron", "NVIDIA"],
    // GitHub Copilot platform models (manufacturer tracked separately; see #61)
    ["hydrafusion", "GitHub Copilot"],
]);

/**
 * Infer the manufacturer from a model id.
 *
 * - A BYOK prefix ("provider/model-id") is stripped first.
 * - The remaining id is split on non-alphanumeric separators; each hint is
 *   matched as a prefix of any segment. The first hint that hits wins.
 * - Returns null when nothing matches (unknown family): callers must treat
 *   null as "no data", never guess.
 */
export function inferVendor(modelId) {
    const bare = String(modelId ?? "").split("/").pop() || "";
    const segments = bare.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    for (const segment of segments) {
        for (const [hint, vendor] of VENDOR_HINTS) {
            if (segment.startsWith(hint)) return vendor;
        }
    }
    return null;
}
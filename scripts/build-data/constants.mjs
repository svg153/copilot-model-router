// Static configuration for the data-build pipeline (issue #446 split).
//
// Pure data only — no imports, no I/O, no side effects. Every other build-data
// step reads from here so a pin bump or a licence change happens in exactly one
// place. Kept separate from the fetch/enrich/write/validate steps so the
// provenance block can be reviewed without wading through pipeline logic.

// Third-party raw sources are pinned to commit SHAs so a rebuild downloads
// byte-identical payloads and reproduces the manifest hashes. models.dev stays
// unpinned: it is a versioned API endpoint, not a raw file at a git ref.
// To bump a pin: get the upstream HEAD sha (gh api repos/<owner>/<repo>/commits/main --jq .sha),
// replace the SHA below, run `node scripts/build-data.mjs`, and commit the
// regenerated snapshot together with the new pin.
export const JEINLEE_BASE =
    "https://raw.githubusercontent.com/jeinlee1991/chinese-llm-benchmark/cd9ce5a66dd37c84beec50ecd0777abc716ed7bc/";

export const SOURCE_URLS = {
    modelsDev: "https://models.dev/api.json",
    showdown:
        "https://raw.githubusercontent.com/verseles/showdown/aba476b837e06609807a8ef0f1125262a360bdc9/data/showdown.json",
    jeinlee: JEINLEE_BASE,
};

// Provenance travels with the generated file: whoever copies only the JSON still
// gets the origin, the licence and what exactly was taken from each source.
export const SOURCE_LICENSES = {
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

// The benchmark repo publishes one markdown table per capability. `reasonmodel`
// is the broad one (a total plus per-domain columns); the rest are single
// capability tables that also carry latency, token spend and cost per 1000
// calls. Values are the capability names the canvas reasons about.
export const JEINLEE_TABLES = {
    "leaderboard/reasonmodel.md": null, // multi-column, handled specially
    "leaderboard/coding.md": "coding",
    "leaderboard/livecodebench.md": "liveCodeBench",
    "leaderboard/TAU.md": "tau",
    "leaderboard/Terminal-Bench-2.0.md": "terminal",
    "leaderboard/agent与工具调用.md": "agent",
};

// Columns of leaderboard/reasonmodel.md, mapped to capability keys.
export const REASONMODEL_COLUMNS = {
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
export const VENDOR_NAMES = {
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
export const PROVIDER_VENDOR = {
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

// Copilot-exclusive model ids that none of the upstream sources (models.dev,
// showdown, benchmarks) carry. Only verifiable fields are allowed here: a
// display label and the manufacturer. Benchmarks, prices, context windows and
// effort options must NEVER be invented for a curated entry — the card keeps
// saying "sin datos" for numbers but shows the correct vendor (issue #62).
export const CURATED_OVERRIDES = {
    maicode11flash: { label: "MAI Code 1.1 Flash", vendor: "Microsoft" },
    maicode2: { label: "MAI Code 2", vendor: "Microsoft" },
    hydrafusion: { label: "HydraFusion", vendor: "Microsoft" },
    hydrafusionmax: { label: "HydraFusion Max", vendor: "Microsoft" },
    hy4flash: { label: "Hy4 Flash", vendor: "Tencent" },
    qwen36: { label: "Qwen 3.6", vendor: "Alibaba" },
    gemma4: { label: "Gemma 4", vendor: "Google" },
};

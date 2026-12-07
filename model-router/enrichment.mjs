// Public model metadata (vendor, price, benchmarks, speed) joined onto the
// session's live catalog.
//
// The runtime tells us which models exist and what they cost against the
// Copilot plan, but it says nothing about who makes a BYOK model, what it costs
// per token, or how well it scores. That information comes from a snapshot built
// by scripts/build-data.mjs and refreshed weekly by a GitHub Action.
//
// Resolution order, so a fresh machine with no network still gets a full panel:
//   1. downloaded copy in artifacts/ (freshest, TTL-bounded)
//   2. the snapshot committed next to this file (always present, works offline)
//   3. heuristics on the model id (for a model newer than the snapshot)

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

// Committed snapshot (~170 KB, refreshed weekly by CI). Its repository-weight
// strategy — which fields cost the most bytes, why it stays versioned instead
// of LFS or runtime-download-only, and the triggers to revisit — is documented
// in docs/snapshot-weight-strategy.md (issue #468).
export const SNAPSHOT_FILE = join(HERE, "data", "models-enriched.json");
export const MANIFEST_FILE = join(HERE, "data", "manifest.json");

/**
 * Issue #277: the pinned SHA-256 of the integrity manifest, written by
 * build-data.mjs and committed alongside it. The manifest is the trusted
 * statement #218 verifies the snapshot against, but it is served over the same
 * mutable `main` channel as the snapshot, so an attacker who controls main can
 * rewrite BOTH sides of that check. Pinning the manifest's own digest inside the
 * reviewed extension package breaks the pair: the fetched manifest is only trusted
 * when it hashes to this value, and the value itself never crosses the network.
 */
export const MANIFEST_PIN_FILE = join(HERE, "data", "manifest.pin.json");

/** Repo the weekly Action pushes the snapshot to. */
export const SNAPSHOT_REPO = "svg153/copilot-model-router";
export const SNAPSHOT_URL = `https://raw.githubusercontent.com/${SNAPSHOT_REPO}/main/model-router/data/models-enriched.json`;
// Issue #218: the integrity manifest the refresh-data.yml flow regenerates in the
// same reviewed PR as the snapshot. At runtime we verify the served snapshot
// against the SHA this manifest declares, so unreviewed content that never
// passed the workflow cannot be trusted.
export const MANIFEST_URL = `https://raw.githubusercontent.com/${SNAPSHOT_REPO}/main/model-router/data/manifest.json`;

/** Manifest key under which build-data.mjs records the snapshot's own digest. */
export const SNAPSHOT_MANIFEST_KEY = "model-router/data/models-enriched.json";

/** Remote fetch budget for the snapshot and its manifest (issue #218). */
export const SNAPSHOT_FETCH_TIMEOUT_MS = 8000;

/**
 * Shared budget for the pair of fetches issued together (issue #234). Each fetch
 * keeps its own SNAPSHOT_FETCH_TIMEOUT_MS; this is the outer deadline that bounds
 * the whole concurrent pair, so a stalled body read cannot add up across the two.
 */
export const SNAPSHOT_PAIR_DEADLINE_MS = 10000;

/** A week matches the Action's cadence; the file changes slowly. */
export const SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Issue #307: transient network failures used to fall straight through to the
 * bundled catalog on the first error, so a momentary ECONNREFUSED/ETIMEDOUT cost
 * a whole refresh cycle. A catalog fetch is now retried with exponential backoff
 * (base * 2^attempt) — 1s, 2s, 4s for the defaults — but only for network-level
 * errors. A 4xx/5xx response or a deadline/timeout abort is terminal: retrying
 * those cannot help and would only push the pair past its shared deadline.
 */
export const SNAPSHOT_FETCH_RETRIES = 3;
/** Base delay for the exponential backoff (retry 1 waits this, retry 2 waits 2x, ...). */
export const SNAPSHOT_BACKOFF_BASE_MS = 1000;
/**
 * Jitter is off by default so the shipped budget is deterministic and easy to
 * reason about; a caller may enable it to spread concurrent clients' retry waves.
 */
export const SNAPSHOT_BACKOFF_JITTER = false;

/** Network-level errno/undici codes that indicate a retry could plausibly succeed. */
const RETRYABLE_NETWORK_CODES = new Set([
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ECONNRESET",
    "EAI_AGAIN",
    "ENOTFOUND",
    "ENOTCONN",
    "EPIPE",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
    "UND_ERR_HEADERS_TIMEOUT",
]);

import { inferVendor as inferVendorShared } from "./vendor-hints.mjs";
import { normalizeKey } from "./normalize.mjs";

// Normalization shared by the extension, build-data.mjs and the client.
// Must agree exactly across all three or the join silently misses.
export { normalizeKey };

export function inferVendor(modelId) {
    return inferVendorShared(modelId);
}

function buildIndex(snapshot) {
    const models = snapshot?.models && typeof snapshot.models === "object" ? snapshot.models : {};
    const aliases = snapshot?.aliases && typeof snapshot.aliases === "object" ? snapshot.aliases : {};
    const keys = Object.keys(models);
    // Only the scored models matter for the benchmark fallback, and keeping that
    // list short keeps the family scan cheap.
    const benchKeys = keys.filter((key) => models[key]?.bench && Object.keys(models[key].bench).length);
    return { models, aliases, keys, benchKeys, generatedAt: snapshot?.meta?.generatedAt ?? null };
}

function median(values) {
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
function lookupBench(index, modelId) {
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

/**
 * Merges snapshot fields onto one catalog model. Runtime values win where the
 * runtime actually knows something (it is authoritative for Copilot billing and
 * for the vendor it reports); the snapshot fills the gaps.
 */
export function applyEnrichment(model, index) {
    const hit = lookupModel(index, model.id);
    const entry = hit?.entry ?? null;
    const exact = hit?.match === "exact";
    const heuristic = inferVendor(model.id);
    // A model can be an exact hit for vendor and price yet carry no benchmark,
    // so the family estimate is only consulted when the entry has no scores.
    const benchFallback = entry?.bench ? null : lookupBench(index, model.id);

    const vendor = (exact && entry?.vendor) || model.vendor || entry?.vendor || heuristic || null;

    return {
        ...model,
        // The normalized key the benchmark snapshot uses, so the client can match
        // a catalog model against a public leaderboard row without guessing. A
        // BYOK id is provider-qualified ("<provider>/<model>"), so the provider
        // half has to go or the join silently misses.
        key: normalizeKey(String(model.id).split("/").pop()),
        vendor,
        // How the vendor was established, so the UI can be honest about guesses.
        vendorSource: model.vendor
            ? "runtime"
            : exact && entry?.vendor
              ? "snapshot"
              : entry?.vendor
                ? "family"
                : heuristic
                  ? "heuristic"
                  : null,
        tier: entry?.tier || model.tier,
        enrichment: hit?.match ?? null,
        context: entry?.context ?? null,
        reasoning: entry?.reasoning ?? null,
        effortOptions: entry?.effortOptions ?? null,
        cost: entry?.cost ?? null,
        blendedCost: entry?.blendedCost ?? null,
        bench: entry?.bench ?? benchFallback?.bench ?? null,
        // True when the scores come from a sibling variant rather than from a
        // direct measurement, so the UI can mark them as an estimate.
        benchEstimated: !entry?.bench && !!benchFallback,
        benchNote: entry?.bench ? null : (benchFallback?.note ?? null),
        rank: entry?.rank ?? null,
        rawBenchmarks: entry?.rawBenchmarks ?? null,
        speed: entry?.speed ?? null,
        latencyS: entry?.latencyS ?? null,
        costPer1kCny: entry?.costPer1kCny ?? null,
        releaseDate: entry?.releaseDate ?? null,
        openWeights: entry?.openWeights ?? null,
        family: entry?.family ?? null,
        familyMatch: entry?.familyMatch === true,
        // True for snapshot entries hand-curated for runtime-only ids (no
        // upstream source); the UI labels their origin as "snapshot (curated)".
        curated: entry?.curated === true,
        sources: entry?.sources ?? [],
    };
}

async function readJson(file) {
    try {
        return JSON.parse(await readFile(file, "utf8"));
    } catch {
        return null;
    }
}

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/**
 * Issue #292: the reason a snapshot refresh was rejected.
 *
 * Until now every rejection in fetchVerifiedSnapshot was a bare `return null`: the
 * panel silently kept the older catalog, so a catalog that stopped updating (a
 * rewritten manifest, a stripped pin, a bad digest) looked exactly like a healthy
 * one. Each rejection site now names its cause, which is what gets logged and what
 * /catalog exposes as `snapshot.fallbackReason`.
 */
export const FALLBACK_REASONS = {
    PAIR_FETCH_FAILED: "snapshot and manifest fetches both failed",
    MANIFEST_FETCH_FAILED: "manifest fetch failed",
    MANIFEST_PIN_MISMATCH: "manifest did not match the pinned digest",
    MANIFEST_UNPARSEABLE: "manifest is not valid JSON",
    MANIFEST_MISSING_DIGEST: "manifest declares no digest for the snapshot",
    SNAPSHOT_FETCH_FAILED: "snapshot fetch failed",
    SNAPSHOT_DIGEST_MISMATCH: "snapshot digest did not match the manifest",
    SNAPSHOT_UNPARSEABLE: "snapshot is not valid JSON",
    SNAPSHOT_WITHOUT_MODELS: "snapshot carries no usable models",
};

const fallbackMessage = (reason) =>
    `[model-router] Falling back to existing catalog (${reason})`;

/** Writes the warning line. Isolated so a caller that already logged is not doubled. */
function warnFallback(reason) {
    try {
        console.warn(fallbackMessage(reason));
    } catch {
        // A host that replaced console.warn must not lose the snapshot.
    }
}

/** Invokes the host hook, tolerating a throwing or rejecting one. */
function notifyFallback(reason, onFallback) {
    if (typeof onFallback !== "function") return;
    try {
        const result = onFallback({ reason, message: fallbackMessage(reason) });
        if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
        // The hook is diagnostics, not part of the result.
    }
}

/**
 * Issue #292: makes a fallback transition visible. The warning always goes to
 * console.warn (the channel the extension's other warnings use); `onFallback`, when
 * supplied, additionally reports it to the host so it can mirror the event into the
 * session log. Reporting must never break enrichment: the caller already holds a
 * usable (if stale) snapshot, so a throwing console or hook — including one that
 * returns a rejected promise — is swallowed here.
 */
function reportFallback(reason, onFallback) {
    warnFallback(reason);
    notifyFallback(reason, onFallback);
}

/** Rejection helper: report the cause, then hand the caller the null it expects. */
function rejectFallback(reason, onFallback) {
    reportFallback(reason, onFallback);
    return null;
}

/**
 * Reads a snapshot file together with the digest of its exact bytes, so the caller
 * can report which snapshot is in use (issue #292). Returns null when the file is
 * missing or unreadable, which is how a fresh machine reaches the bundled copy.
 */
async function readSnapshotFile(file) {
    try {
        const text = await readFile(file, "utf8");
        const json = JSON.parse(text);
        return { json, sha256: sha256Hex(text), bytes: Buffer.byteLength(text) };
    } catch {
        return null;
    }
}

/**
 * Issue #277: reads the build-time pinned SHA-256 of the integrity manifest from the
 * copy bundled inside the extension package. Returns the lowercase hex digest, or
 * null when no pin is present/valid (older package, or the pin file was stripped):
 * in that case the caller falls back to the #218 behavior, so a package without a
 * pin still verifies snapshots and degrades instead of crashing.
 */
export async function readPinnedManifestSha(pinFile = MANIFEST_PIN_FILE) {
    const pin = await readJson(pinFile);
    const sha = pin?.sha256;
    if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) return null;
    return sha.toLowerCase();
}

/**
 * Combines the per-request timeout with the pair deadline (issue #234). Both must
 * be able to abort the request, including while its body is still streaming.
 */
function requestSignal(timeoutMs, shared) {
    const perRequest = AbortSignal.timeout(timeoutMs);
    if (!shared) return perRequest;
    if (typeof AbortSignal.any === "function") return AbortSignal.any([perRequest, shared]);
    // Node < 20.3 has no AbortSignal.any: bridge the two signals by hand.
    const controller = new AbortController();
    const abort = () => controller.abort(shared.reason);
    if (shared.aborted) abort();
    else shared.addEventListener("abort", abort, { once: true });
    perRequest.addEventListener("abort", () => controller.abort(perRequest.reason), { once: true });
    return controller.signal;
}

/**
 * Issue #307: walks the error/cause chain (undici wraps a network failure as
 * `TypeError: fetch failed` whose `cause` carries the real errno) and returns the
 * first retryable code it finds, or null. An abort (TimeoutError/AbortError from a
 * per-request timeout or the shared deadline) is deliberately NOT retryable: it
 * means the budget is spent, not that the wire was momentarily down.
 */
function retryableNetworkCode(err) {
    for (let e = err; e && typeof e === "object"; e = e.cause) {
        if (typeof e.code === "string" && RETRYABLE_NETWORK_CODES.has(e.code)) return e.code;
    }
    return null;
}

function isRetryableFetchError(err) {
    if (!err) return false;
    if (retryableNetworkCode(err)) return true;
    // A bare TypeError from fetch() with no abort signal in it is a network failure.
    return err.name === "TypeError" && !/abort/i.test(String(err.message ?? ""));
}

/** Exponential backoff: base * 2^attempt, with optional decorrelated (full) jitter. */
function backoffDelayMs(attempt, baseMs, jitter) {
    const raw = baseMs * 2 ** attempt;
    if (!jitter || raw <= 0) return raw;
    return Math.max(1, Math.round(raw * (0.5 + Math.random() * 0.5)));
}

/**
 * Waits `ms` unless a sleep implementation is injected (deterministic tests) or the
 * shared deadline aborts first, in which case the wait is cut short so the pair
 * never runs past its budget.
 */
async function waitBackoff(ms, sleepImpl, deadline) {
    if (deadline?.aborted) return;
    if (typeof sleepImpl === "function") {
        await sleepImpl(ms, deadline);
        return;
    }
    await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        if (deadline) {
            const stop = () => {
                clearTimeout(timer);
                resolve();
            };
            if (deadline.aborted) stop();
            else deadline.addEventListener("abort", stop, { once: true });
        }
    });
}

/** Records each retry attempt so an operator can see a flaky catalog, not just the final fallback. */
function logRetry({ url, attempt, retries, delayMs, reason }) {
    const line = `[model-router] Retrying catalog fetch (${attempt}/${retries}) after transient error in ${delayMs}ms`;
    try {
        console.warn(line, reason ? `(${reason})` : "");
    } catch {
        // A host that replaced console.warn must not lose the retry.
    }
}

/** One fetch attempt: resolves to the body text, or a `{ retryable }` failure marker. */
async function attemptFetchText(url, timeoutMs, deadline, fetchImpl) {
    const doFetch = fetchImpl ?? globalThis.fetch;
    try {
        const response = await doFetch(url, {
            signal: requestSignal(timeoutMs, deadline),
            headers: { "user-agent": "copilot-model-router" },
        });
        // 4xx/5xx is a definitive answer from the server, not a transient wire fault.
        if (!response?.ok) return { text: null, retryable: false };
        return { text: await response.text(), retryable: false };
    } catch (err) {
        return { text: null, retryable: isRetryableFetchError(err), reason: retryableNetworkCode(err) ?? err?.name };
    }
}

/**
 * Fetches a catalog resource, retrying transient network errors with exponential
 * backoff (issue #307). `fetchImpl` and `sleepImpl` are injectable so tests drive
 * the retry path deterministically, without real waits or real network access;
 * when unset the defaults are the global fetch and a real timer. On the final
 * failure — retries exhausted, or a non-retryable error — it returns null, which is
 * the existing graceful-degradation signal the callers already handle.
 */
async function fetchText(url, timeoutMs, deadline = null, opts = {}) {
    const {
        fetchImpl = null,
        sleepImpl = null,
        retries = SNAPSHOT_FETCH_RETRIES,
        backoffBaseMs = SNAPSHOT_BACKOFF_BASE_MS,
        jitter = SNAPSHOT_BACKOFF_JITTER,
        onRetry = null,
    } = opts;
    let attempt = 0;
    for (;;) {
        const result = await attemptFetchText(url, timeoutMs, deadline, fetchImpl);
        if (result.text !== null) return result.text;
        const canRetry = result.retryable && attempt < retries && !deadline?.aborted;
        if (!canRetry) return null;
        const delayMs = backoffDelayMs(attempt, backoffBaseMs, jitter);
        const info = { url, attempt: attempt + 1, retries, delayMs, reason: result.reason };
        if (typeof onRetry === "function") onRetry(info);
        else logRetry(info);
        await waitBackoff(delayMs, sleepImpl, deadline);
        attempt += 1;
    }
}

/**
 * Downloads the snapshot only if it matches the integrity manifest.
 *
 * Issue #218: SNAPSHOT_URL points at the mutable `main` branch, so anything
 * pushed there (accidentally or maliciously) would otherwise reach the panel
 * unverified. The refresh-data.yml workflow regenerates `manifest.json` in the
 * same reviewed PR as the snapshot and runs `build-data.mjs --verify` before the
 * PR opens, so the manifest is the trusted statement of what the snapshot bytes
 * should hash to. We hash the served snapshot against that statement and return
 * nothing unless they agree — the caller keeps the local cached copy.
 *
 * There is deliberately no static SHA pin: the snapshot changes every refresh, and
 * a fixed pin would reject every legitimate update. Any fetch error, timeout, or
 * digest mismatch returns null so the caller falls back to the cached snapshot.
 *
 * Issue #234: the manifest and the snapshot are independent resources, so they are
 * fetched concurrently instead of one after the other. `Promise.allSettled` (not
 * `Promise.all`) keeps the healthy response observable while the pair is bounded by
 * a single shared deadline on top of each request's own timeout. The verification
 * logic is unchanged: bytes are only trusted when they match the manifest digest.
 *
 * Issue #277: the pair above is still TOFU-trust-on-first-use because the manifest
 * itself crosses the mutable channel. When a `manifestPin` (the build-time SHA-256
 * of the manifest, read from the bundled package via readPinnedManifestSha) is
 * supplied, the fetched manifest must hash to it BEFORE its snapshot digest is
 * trusted; a manifest that does not match the pin is rejected outright, so an
 * attacker who controls main can no longer rewrite both the manifest and the
 * snapshot to pass the check. When no pin is supplied the behavior is unchanged
 * (#218), which keeps the degraded path documented and crash-free.
 *
 * Issue #292: every rejection now names its cause. The transition is logged with
 * console.warn and reported to the optional `onFallback` hook, so a caller that
 * keeps a stale catalog can say why. The returned value is unchanged (the snapshot
 * or null), which keeps the happy path silent and every existing caller intact.
 */
export async function fetchVerifiedSnapshot({
    snapshotUrl = SNAPSHOT_URL,
    manifestUrl = MANIFEST_URL,
    manifestKey = SNAPSHOT_MANIFEST_KEY,
    manifestPin = null,
    timeoutMs = SNAPSHOT_FETCH_TIMEOUT_MS,
    deadlineMs = SNAPSHOT_PAIR_DEADLINE_MS,
    onFallback = null,
    onVerified = null,
    // Issue #307: retry budget for transient network faults. fetchImpl/sleepImpl are
    // injectable so tests exercise the retry path without real waits or real network.
    retries = SNAPSHOT_FETCH_RETRIES,
    backoffBaseMs = SNAPSHOT_BACKOFF_BASE_MS,
    jitter = SNAPSHOT_BACKOFF_JITTER,
    fetchImpl = null,
    sleepImpl = null,
    onRetry = null,
} = {}) {
    const retryOpts = { fetchImpl, sleepImpl, retries, backoffBaseMs, jitter, onRetry };
    const deadline = new AbortController();
    // Ref'd on purpose: while the pair is outstanding there genuinely is work to
    // wait for, and the timer is cleared in the finally below as soon as both
    // requests settle. An unref'd timer would let a short-lived process exit while
    // the fetches are still in flight, so it was rejected (issue #247).
    // Consequence for library consumers (issue #247): if a fetch hangs, this ref'd
    // timer delays process exit by at most `deadlineMs` (default
    // SNAPSHOT_PAIR_DEADLINE_MS = 10 s) — after that the deadline fires, the
    // in-flight requests abort and the finally clears the timer. Normal callers
    // see no delay: the timer never outlives the awaited Promise.allSettled.
    const timer = setTimeout(() => deadline.abort(new Error("snapshot fetch deadline")), deadlineMs);
    let manifestText;
    let snapshotText;
    try {
        const [manifestResult, snapshotResult] = await Promise.allSettled([
            fetchText(manifestUrl, timeoutMs, deadline.signal, retryOpts),
            fetchText(snapshotUrl, timeoutMs, deadline.signal, retryOpts),
        ]);
        manifestText = manifestResult.status === "fulfilled" ? manifestResult.value : null;
        snapshotText = snapshotResult.status === "fulfilled" ? snapshotResult.value : null;
    } finally {
        clearTimeout(timer);
    }

    if (!manifestText) {
        return rejectFallback(
            snapshotText === null
                ? FALLBACK_REASONS.PAIR_FETCH_FAILED
                : FALLBACK_REASONS.MANIFEST_FETCH_FAILED,
            onFallback
        );
    }

    // Issue #277: when a pinned manifest digest is available, the fetched manifest
    // must hash to it before we trust anything it declares. Same trailing-newline
    // tolerance as the snapshot check, since build-data writes the manifest with a
    // final newline and raw.githubusercontent serves those exact bytes.
    if (manifestPin) {
        const manifestDigest = sha256Hex(manifestText);
        const pinOk = manifestDigest === manifestPin
            || sha256Hex(manifestText.replace(/\n$/, "")) === manifestPin;
        if (!pinOk) return rejectFallback(FALLBACK_REASONS.MANIFEST_PIN_MISMATCH, onFallback);
    }

    let manifest;
    try {
        manifest = JSON.parse(manifestText);
    } catch {
        return rejectFallback(FALLBACK_REASONS.MANIFEST_UNPARSEABLE, onFallback);
    }
    const expected = manifest?.artifacts?.[manifestKey]?.sha256;
    if (typeof expected !== "string" || !expected) {
        return rejectFallback(FALLBACK_REASONS.MANIFEST_MISSING_DIGEST, onFallback);
    }

    if (!snapshotText) return rejectFallback(FALLBACK_REASONS.SNAPSHOT_FETCH_FAILED, onFallback);
    // build-data.mjs records the digest of the file as committed, which carries a
    // trailing newline; raw.githubusercontent serves those exact bytes, so we hash
    // the body as-is and accept a missing trailing newline for robustness.
    const digest = sha256Hex(snapshotText);
    const ok = digest === expected || sha256Hex(snapshotText.replace(/\n$/, "")) === expected;
    if (!ok) return rejectFallback(FALLBACK_REASONS.SNAPSHOT_DIGEST_MISMATCH, onFallback);

    try {
        const parsed = JSON.parse(snapshotText);
        if (parsed?.models) {
            // Issue #292: hands the caller the digest of the bytes just accepted, so it
            // can report the identity of the snapshot in use without re-reading it.
            // `digest` (not `expected`) because the manifest is tolerant of a missing
            // trailing newline: the bytes we hold are what a client can recompute.
            if (typeof onVerified === "function") {
                try {
                    onVerified({ sha256: digest, bytes: Buffer.byteLength(snapshotText) });
                } catch {
                    // Diagnostics only: a throwing hook must not discard verified bytes.
                }
            }
            return parsed;
        }
        return rejectFallback(FALLBACK_REASONS.SNAPSHOT_WITHOUT_MODELS, onFallback);
    } catch {
        return rejectFallback(FALLBACK_REASONS.SNAPSHOT_UNPARSEABLE, onFallback);
    }
}

let cache = null;

/** Newer of two snapshots, ignoring ones with no usable body. */
function newest(candidates) {
    return candidates
        .filter((snapshot) => snapshot?.models && Object.keys(snapshot.models).length)
        .sort(
            (a, b) =>
                Date.parse(b?.meta?.generatedAt ?? 0) - Date.parse(a?.meta?.generatedAt ?? 0)
        )[0] ?? null;
}

/**
 * Loads the snapshot, refreshing from GitHub when the copy on hand is older than
 * the TTL. Never throws: a panel with stale data beats a panel that fails.
 *
 * Issue #218: a remote refresh is only trusted when its bytes match the SHA
 * declared by the integrity manifest (see fetchVerifiedSnapshot). On a mismatch,
 * timeout, or any fetch error the remote content is discarded and the locally
 * cached snapshot is used instead. `integrity` reports the outcome:
 *   "verified"  the remote snapshot passed the manifest check and is being used
 *   "fallback"  a refresh was attempted but the remote was rejected/unavailable
 *   null        no refresh was needed (the local copy is fresh enough)
 *
 * Issue #277: unless `manifestPin` is passed explicitly, the bundled manifest pin is
 * read from the package and enforced (a fetched manifest that does not hash to it is
 * rejected). Passing `manifestPin: null` opts out, e.g. for a package with no pin.
 *
 * Issue #292: the fallback transition is made visible. `fetchVerifiedSnapshot` logs
 * the specific cause, `fallbackReason` records it on the cached result, `onFallback`
 * lets the host mirror it into its own log, and `snapshotInfo` describes the snapshot
 * that is actually in use (source, integrity, byte digest, age against the TTL) so a
 * consumer such as /catalog can report it instead of leaving it inferred.
 */
export async function loadEnrichment({
    force = false,
    cacheFile = null,
    snapshotUrl = SNAPSHOT_URL,
    manifestUrl = MANIFEST_URL,
    manifestPin = undefined,
    timeoutMs = SNAPSHOT_FETCH_TIMEOUT_MS,
    deadlineMs = SNAPSHOT_PAIR_DEADLINE_MS,
    onFallback = null,
    // Issue #307: forwarded to fetchVerifiedSnapshot so a caller (or a test) can tune
    // or disable the retry budget and inject fetchImpl/sleepImpl.
    retries = SNAPSHOT_FETCH_RETRIES,
    backoffBaseMs = SNAPSHOT_BACKOFF_BASE_MS,
    jitter = SNAPSHOT_BACKOFF_JITTER,
    fetchImpl = null,
    sleepImpl = null,
    onRetry = null,
} = {}) {
    if (cache && !force) return cache;

    const bundledFile = await readSnapshotFile(SNAPSHOT_FILE);
    const downloadedFile = cacheFile ? await readSnapshotFile(cacheFile) : null;
    const bundled = bundledFile?.json ?? null;
    const downloaded = downloadedFile?.json ?? null;
    let snapshot = newest([bundled, downloaded]) ?? bundled;
    // The digest of the bytes the snapshot came from, so `snapshotInfo.sha256` means
    // "these exact bytes" and can be compared against the integrity manifest.
    let snapshotFile = snapshot === bundled ? bundledFile : downloadedFile;

    let integrity = null;
    let fallbackReason = null;
    const age = Date.now() - Date.parse(snapshot?.meta?.generatedAt ?? 0);
    if (force || !Number.isFinite(age) || age > SNAPSHOT_TTL_MS) {
        const pin = manifestPin === undefined ? await readPinnedManifestSha() : manifestPin;
        let verified = null;
        const remote = await fetchVerifiedSnapshot({
            snapshotUrl,
            manifestUrl,
            manifestPin: pin,
            timeoutMs,
            deadlineMs,
            retries,
            backoffBaseMs,
            jitter,
            fetchImpl,
            sleepImpl,
            onRetry,
            // fetchVerifiedSnapshot already wrote the warning line; this only records
            // the cause on the result and forwards it to the host hook.
            onFallback: (info) => {
                fallbackReason = info.reason;
                notifyFallback(info.reason, onFallback);
            },
            onVerified: (info) => {
                verified = info;
            },
        });
        integrity = remote ? "verified" : "fallback";
        const better = newest([snapshot, remote]);
        if (better && better !== snapshot) {
            snapshot = better;
            // The remote bytes were accepted because they hash to this digest.
            snapshotFile = verified;
            if (cacheFile) {
                try {
                    await mkdir(dirname(cacheFile), { recursive: true });
                    await writeFile(cacheFile, JSON.stringify(snapshot), "utf8");
                } catch {
                    // A read-only home directory just means we re-fetch next time.
                }
            }
        }
    }

    const source = snapshot && snapshot === bundled ? "bundled" : snapshot ? "downloaded" : "none";
    const generatedAt = snapshot?.meta?.generatedAt ?? null;
    const generatedAtMs = Date.parse(generatedAt ?? "");
    const ageMs = Number.isFinite(generatedAtMs) ? Date.now() - generatedAtMs : null;

    cache = {
        index: buildIndex(snapshot),
        meta: snapshot?.meta ?? null,
        snapshot,
        source,
        integrity,
        fallbackReason,
        snapshotInfo: {
            source,
            integrity,
            fallbackReason,
            sha256: snapshotFile?.sha256 ?? null,
            bytes: snapshotFile?.bytes ?? null,
            generatedAt,
            ageMs,
            ttlMs: SNAPSHOT_TTL_MS,
            // True when the copy being served is older than the refresh budget. The
            // fallback itself is reported by `integrity`, which is a different fact: a
            // rejected refresh can still leave a fresh copy in place.
            expired: ageMs !== null && ageMs > SNAPSHOT_TTL_MS,
        },
    };
    return cache;
}

export function resetEnrichmentCache() {
    cache = null;
}

/**
 * Compact leaderboard for the canvas: only the models the snapshot actually has
 * scores for, best first. Keeping this derived (rather than shipping the raw
 * snapshot to the iframe) keeps the payload an order of magnitude smaller.
 */
export function benchmarkRows(snapshot) {
    const models = snapshot?.models && typeof snapshot.models === "object" ? snapshot.models : {};
    const rows = [];
    for (const [id, entry] of Object.entries(models)) {
        const bench = entry?.bench;
        if (!bench || !Object.keys(bench).length) continue;
        rows.push({
            id,
            label: entry.label || id,
            vendor: entry.vendor ?? null,
            tier: entry.tier ?? null,
            blendedCost: entry.blendedCost ?? null,
            context: entry.context ?? null,
            releaseDate: entry.releaseDate ?? null,
            reasoning: entry.reasoning ?? null,
            bench,
            rank: entry.rank ?? null,
            speed: entry.speed ?? null,
            latencyS: entry.latencyS ?? null,
            sources: entry.sources ?? [],
        });
    }
    return rows.sort(
        (a, b) => (b.bench.total ?? -1) - (a.bench.total ?? -1) || a.label.localeCompare(b.label)
    );
}

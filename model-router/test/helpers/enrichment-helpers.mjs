// Shared helpers for the enrichment test files (issue #431): the snapshot
// verification fixtures (SHA/manifest/pin mocks, fetch mocks with delays and
// concurrency tracking, retry scripts, warning capture) used by
// enrichment-fetch.test.mjs, enrichment-diagnostics.test.mjs and
// enrichment-schema.test.mjs. Extracted verbatim from the former
// enrichment.test.mjs so the asserts in each file stay byte-identical.
import { createHash } from "node:crypto";
import { SNAPSHOT_MANIFEST_KEY } from "../../enrichment.mjs";

export const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// A hand-built index shaped exactly like buildIndex()'s output, so the family
// estimation logic is tested without depending on which models the current
// snapshot happens to measure.
export function makeIndex(models) {
    const keys = Object.keys(models);
    return {
        models,
        aliases: {},
        keys,
        benchKeys: keys.filter((key) => models[key]?.bench && Object.keys(models[key].bench).length),
        generatedAt: null,
    };
}

// Swaps globalThis.fetch for a URL router and restores it after the body runs.
export async function withFetchMock(routes, body) {
    const original = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
        const handler = routes[String(url)];
        if (!handler) throw new Error("unexpected fetch: " + url);
        return handler(url, opts);
    };
    try {
        return await body();
    } finally {
        globalThis.fetch = original;
    }
}

export const jsonResponse = (payloadText) => ({
    ok: true,
    text: async () => payloadText,
});

export function manifestDeclaring(sha) {
    return JSON.stringify({
        schema: 1,
        algorithm: 'sha256',
        artifacts: { [SNAPSHOT_MANIFEST_KEY]: { sha256: sha, bytes: 1 } },
    });
}

export const SNAP_URL = 'https://example.invalid/snapshot.json';
export const MANI_URL = 'https://example.invalid/manifest.json';

// Fetch handler that resolves with `payloadText` after `ms` milliseconds (Infinity:
// only the abort signal can settle it) and rejects when the request's signal
// aborts, which is how a real aborted fetch behaves.
//
// The handle it waits on is deliberately ref'd: node:test on Node 20/22 fails a
// pending test as soon as the event loop has no ref'd resource left to wait for
// ("Promise resolution is still pending but the event loop has already resolved"),
// so a mock that settles on an abort or after a delay keeps the loop alive itself
// instead of relying on the code under test to do it.
export function delayedFetch(payloadText, ms) {
    return (url, opts) =>
        new Promise((resolve, reject) => {
            const aborted = () =>
                Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
            let timer = null;
            const keepAlive = setInterval(() => {}, 50);
            const settle = (fn, arg) => {
                clearInterval(keepAlive);
                if (timer !== null) clearTimeout(timer);
                fn(arg);
            };
            const signal = opts && opts.signal;
            if (signal) {
                signal.addEventListener('abort', () => settle(reject, aborted()), { once: true });
                if (signal.aborted) {
                    settle(reject, aborted());
                    return;
                }
            }
            if (Number.isFinite(ms)) {
                timer = setTimeout(() => settle(resolve, jsonResponse(payloadText)), ms);
            }
        });
}

// Wraps delayedFetch to record how many requests were in flight at once, so the
// concurrency claim is asserted structurally and not only through wall clock.
export function concurrent(delayMs, payloadText, tracker) {
    return async (url, opts) => {
        tracker.urls.push(String(url));
        tracker.active += 1;
        tracker.peak = Math.max(tracker.peak, tracker.active);
        try {
            return await delayedFetch(payloadText, delayMs)(url, opts);
        } finally {
            tracker.active -= 1;
        }
    };
}

export const newTracker = () => ({ urls: [], active: 0, peak: 0 });

export const verifiedPair = (snapshotText, delayMs, tracker) => ({
    [MANI_URL]: concurrent(delayMs, manifestDeclaring(sha256Hex(snapshotText)), tracker),
    [SNAP_URL]: concurrent(delayMs, snapshotText, tracker),
});

// Captures console.warn instead of letting it reach the test output, and returns
// the lines it saw so a test can assert on the warning itself.
export async function capturingWarnings(body) {
    const original = console.warn;
    const lines = [];
    console.warn = (...args) => {
        lines.push(args.join(' '));
    };
    try {
        const result = await body();
        return { result, lines };
    } finally {
        console.warn = original;
    }
}

// Builds a fetchImpl that routes by URL through a per-URL script. A script is an
// array of actions; the Nth call runs the Nth action (the last one repeats). An
// action is either a response-shaped object, or a function that throws.
export function scriptedFetch(script) {
    const attempts = {};
    const impl = async (url) => {
        const key = String(url);
        const actions = script[key];
        if (!actions) throw new Error('unexpected fetch: ' + key);
        const index = attempts[key] = (attempts[key] ?? 0) + 1;
        const action = actions[Math.min(index - 1, actions.length - 1)];
        if (typeof action === 'function') return action(index, key);
        return action;
    };
    impl.attempts = (url) => attempts[String(url)] ?? 0;
    return impl;
}

// A transient network fault shaped like undici's (TypeError whose cause carries the
// errno code), which is what real ECONNREFUSED/ETIMEDOUT look like at runtime.
export function transient(code = 'ECONNREFUSED') {
    return () => {
        const err = new TypeError('fetch failed');
        err.cause = Object.assign(new Error(code), { code });
        throw err;
    };
}

// Records the backoff delays instead of waiting on them, so tests run instantly.
export function sleepRecorder() {
    const delays = [];
    const impl = async (ms) => {
        delays.push(ms);
    };
    impl.delays = delays;
    return impl;
}

export const SNAP_BODY = (label = 'GPT-6 Luna') => {
    const snapshot = { meta: { generatedAt: '2026-12-01T00:00:00.000Z' }, models: { gpt6luna: { label } } };
    return JSON.stringify(snapshot) + '\n';
};

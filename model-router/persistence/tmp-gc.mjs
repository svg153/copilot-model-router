// Orphaned-tmp garbage collection (issue #200, extracted verbatim from
// routing-persistence.mjs).
//
// Hygiene for `writeAtomic` temporaries stranded by a crash between write and
// rename. It reclaims them during reconcile / startup. Uses the raw fs bindings
// on purpose, not the injection seam, so a GC pass never becomes an injectable
// failure point.

import { readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { readEnv } from "../routing/env.mjs";

import { ROUTERS_DIR } from "./paths.mjs";

/**
 * GC of orphaned writeAtomic temporaries (issue #179).
 *
 * `writeAtomic` writes to a uniquely named `${target}.${pid}.${ts}.${seq}.tmp`
 * and renames it onto the target. If the process is killed between the write and
 * the rename, the tmp is stranded in ROUTERS_DIR forever — nothing else collects
 * it (`readRouterFiles` ignores non-`.json`, and `listRenameJournals` only settles
 * `.rename-*` markers). These files never affect the revision fingerprint or load,
 * so this is pure hygiene: reclaim them during reconcile/startup.
 *
 * Safety rules (a tmp is only removed when we are sure no writer owns it):
 * - only files matching the writeAtomic naming scheme are considered; anything
 *   else ending in `.tmp` is left untouched;
 * - files carrying OUR pid are never removed — they belong to a writeAtomic still
 *   in flight in this process;
 * - files from another pid are removed once their age reaches the threshold
 *   (strictly younger files are kept), so a concurrent write in a live process
 *   (which stamps a fresh timestamp) is safe. A tmp's ts is stamped once when
 *   writeAtomic creates the file and is never refreshed afterwards, so once its
 *   writer is gone the orphan simply ages out on its own.
 *
 * The threshold defaults to 2 minutes (writeAtomic completes in milliseconds) and
 * is overridable via COPILOT_ROUTER_TMP_GC_MS for tests. Issue #193: any override
 * is clamped to a small floor (TMP_GC_MIN_AGE_MS) so a test threshold of 0 cannot
 * reclaim a foreign tmp being written in the same instant — the race flagged in
 * the PR #190 review. Reclaiming an in-flight tmp requires the file to predate
 * the floor, which the floor itself guarantees is observed (its creation-time ts
 * lands inside the window).
 */
const TMP_SUFFIX = ".tmp";
const DEFAULT_TMP_MAX_AGE_MS = 120_000;
// Issue #193: minimum age a foreign tmp must reach before the GC may reclaim it,
// even when COPILOT_ROUTER_TMP_GC_MS is configured lower. Protects a tmp another
// live process is writing right now (its fresh ts lands inside this window).
const TMP_GC_MIN_AGE_MS = 1_000;
// Issue #212: tolerance for a foreign writer whose clock runs slightly ahead of
// ours. A ts within this window of `now` is still treated as a fresh in-flight
// write and kept. A ts clearly further in the future cannot come from a recent
// writeAtomic (which stamps the ts once, at creation), so it signals a stale or
// corrupted name: without this handling its age (now - ts) is negative and the
// file would never reach the threshold, stranding it on disk forever.
const TMP_GC_FUTURE_SKEW_MS = 5_000;

function tmpMaxAgeMs() {
    const raw = Number(readEnv("COPILOT_ROUTER_TMP_GC_MS"));
    const configured = Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TMP_MAX_AGE_MS;
    return Math.max(configured, TMP_GC_MIN_AGE_MS);
}

/** Parses `${base}.${pid}.${tsBase36}.${seqBase36}.tmp` into { pid, ts } or null.
 * @param {string} name
 * @returns {{ pid: number; ts: number } | null}
 */
function parseTmpName(name) {
    if (!name.endsWith(TMP_SUFFIX)) return null;
    const parts = name.slice(0, -TMP_SUFFIX.length).split(".");
    if (parts.length < 4) return null;
    const pidPart = parts[parts.length - 3];
    const tsPart = parts[parts.length - 2];
    const seqPart = parts[parts.length - 1];
    if (!/^\d+$/.test(pidPart) || !/^[0-9a-z]+$/.test(tsPart) || !/^[0-9a-z]+$/.test(seqPart)) {
        return null;
    }
    const pid = Number(pidPart);
    const ts = parseInt(tsPart, 36);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(ts) || ts <= 0) return null;
    return { pid, ts };
}

/**
 * Removes orphaned writeAtomic temporaries from `dir`. Returns the count of
 * files this pass actually reclaimed. Never throws: an unlink that fails (a
 * concurrent writer re-claimed the name, a transient lock) is skipped and left
 * uncounted. Call only while holding the routers lock. Defaults to ROUTERS_DIR;
 * the reconcile also runs it over dirname(ROUTING_FILE) to catch routing.json
 * temporaries stranded in ARTIFACT_DIR (#192).
 *
 * @param {string} [dir]
 * @returns {Promise<{ removed: number }>}
 */
export async function gcOrphanedTmpFiles(dir = ROUTERS_DIR) {
    let entries;
    try {
        entries = await readdir(dir);
    } catch {
        return { removed: 0 };
    }
    const now = Date.now();
    const maxAge = tmpMaxAgeMs();
    let removed = 0;
    for (const name of entries) {
        const meta = parseTmpName(name);
        if (!meta) continue;
        if (meta.pid === process.pid) continue;
        // Issue #212: a future embedded ts made `now - meta.ts` negative, so the
        // old age check kept the file forever. Absorb a small clock skew (a live
        // writer slightly ahead of us) by keeping it, but a clearly-future ts
        // cannot be a recent write (writeAtomic stamps the ts once at creation),
        // so treat it as an orphan and reclaim it past the threshold.
        if (meta.ts > now) {
            if (meta.ts - now <= TMP_GC_FUTURE_SKEW_MS) continue;
        } else if (now - meta.ts < maxAge) {
            continue;
        }
        // Issue #192: only count a file this pass actually reclaimed. A failed
        // unlink (a concurrent writer re-claimed the name, a transient Windows
        // lock, or a stray non-file matching the scheme) leaves the entry on
        // disk, so incrementing the counter there would overstate the result.
        try {
            await unlink(join(dir, name));
            removed += 1;
        } catch {
            /* unlink failed: the file is still there, don't count it */
        }
    }
    return { removed };
}

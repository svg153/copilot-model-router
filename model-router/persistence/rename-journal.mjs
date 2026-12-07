// Write-ahead rename journal (issue #200, extracted verbatim from
// routing-persistence.mjs).
//
// A rename used to be "write the new file, then unlink the old one": between the
// two a window existed where both routers were visible, and a crash inside it
// left the duplicate on disk. The rename is now a swap journalled by a marker:
// the intent ({from, to, staged content, previous content}) lands first as a
// hidden ".rename-*" sidecar — deliberately not .json, so readRouterFiles (and
// therefore every revision fingerprint) never sees it. The new content is
// written onto the OLD path, then a single atomic filesystem move swaps the
// name: the two files never coexist because the new name appears at the exact
// instant the old one disappears. A crash at any point leaves the marker behind,
// and reconcileRouters() — run at the head of every mutation, under the lock,
// and again at every server startup (issue #178) — completes or abandons the
// swap deterministically from the marker's own data.
//
// All disk operations here go through the injactable fsRename / fsWriteFile /
// fsUnlink wrappers from atomic-write.mjs, so the crash-recovery suite can arm a
// one-shot failure at each point of the sequence; commitJournaledRename must
// resolve the SAME seam instance the tests reach through the facade.

import { mkdir, readFile, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import { isSafeRouterName } from "../routing-core.mjs";
import { fsRename, fsUnlink, fsWriteFile, writeAtomic } from "./atomic-write.mjs";
import { ROUTERS_DIR } from "./paths.mjs";

export const RENAME_JOURNAL_PREFIX = ".rename-";
let renameJournalSeq = 0;

/**
 * @returns {Promise<string[]>} the pending ".rename-*" marker filenames, sorted.
 */
export async function listRenameJournals() {
    let entries;
    try {
        entries = await readdir(ROUTERS_DIR);
    } catch {
        return [];
    }
    return entries.filter((entry) => entry.startsWith(RENAME_JOURNAL_PREFIX)).sort();
}

/**
 * Settles one rename marker. The staged-new-content case completes the move
 * (that is the committed intent of a write-ahead marker) — but only when the
 * target is absent or already holds the staged bytes: a marker whose target
 * was rewritten with newer content in the meantime is abandoned, never renamed
 * over (#180). A create-only intent
 * whose target never appeared is replayed; every other case (the old file still
 * holds the pre-rename bytes, a later external write owns the directory, the
 * move already landed) abandons the marker and leaves the current bytes alone,
 * so recovery never clobbers a newer truth. Markers carrying unsafe names are
 * stale or tampered artifacts: dropped without touching any router file, the
 * same #162 guard the mutation paths apply.
 *
 * @param {string} entry - the marker filename (e.g. ".rename-m1x2ab").
 * @returns {Promise<void>}
 */
export async function finaliseRenameJournal(entry) {
    const journalPath = join(ROUTERS_DIR, entry);
    let journal;
    try {
        journal = JSON.parse(await readFile(journalPath, "utf8"));
    } catch {
        // A marker too broken to parse carries no recoverable intent: drop it.
        await unlink(journalPath).catch(() => {});
        return;
    }
    const from = journal?.from;
    const to = journal?.to;
    const content = journal?.content;
    if (
        typeof from !== "string" ||
        typeof to !== "string" ||
        typeof content !== "string" ||
        !isSafeRouterName(from) ||
        !isSafeRouterName(to)
    ) {
        await unlink(journalPath).catch(() => {});
        return;
    }
    const fromFile = join(ROUTERS_DIR, `${from}.json`);
    const toFile = join(ROUTERS_DIR, `${to}.json`);
    /** @type {string | null} */
    let fromRaw = null;
    try {
        fromRaw = await readFile(fromFile, "utf8");
    } catch {
        /* the old name is already gone */
    }
    let toExists = false;
    try {
        toExists = (await stat(toFile)).isFile();
    } catch {
        /* the new name has not appeared yet */
    }
    if (fromRaw === content) {
        // Crashed between staging the content and moving it: complete the swap.
        // Issue #180 (newer-truth guard): rename() replaces an existing target,
        // so before replaying it the target must be absent or already carry the
        // staged bytes. A stale or tampered journal whose new name now holds a
        // DIFFERENT, newer truth must be abandoned instead of destroying it —
        // the same invariant the abandon branches above rely on.
        let toIsStagedTruth = !toExists;
        if (toExists) {
            try {
                toIsStagedTruth = (await readFile(toFile, "utf8")) === content;
            } catch {
                toIsStagedTruth = false;
            }
        }
        if (toIsStagedTruth) {
            try {
                await fsRename(fromFile, toFile);
            } catch {
                await writeAtomic(toFile, content).catch(() => {});
                await fsUnlink(fromFile).catch(() => {});
            }
        }
        // When the target holds newer bytes the swap is abandoned: the staged
        // old name keeps its bytes untouched and only the journal is retired.
    } else if (fromRaw === null && !toExists) {
        // The old name was already absent when the rename started: the intent
        // was a plain create under the new name; replay it.
        await writeAtomic(toFile, content).catch(() => {});
    }
    await unlink(journalPath).catch(() => {});
}

/**
 * Old-path-first rename under the marker, so both names are never visible at
 * once and a mid-operation death leaves a recoverable journal behind. On any
 * in-process failure the staged bytes are rolled back (the client saw an error,
 * so it must see the old state), and the marker is retired either way.
 *
 * @param {{ from: string; to: string; json: string }} rename - old name, new name and the staged content.
 * @returns {Promise<void>}
 */
export async function commitJournaledRename({ from, to, json }) {
    await mkdir(ROUTERS_DIR, { recursive: true });
    const fromFile = join(ROUTERS_DIR, `${from}.json`);
    const toFile = join(ROUTERS_DIR, `${to}.json`);
    renameJournalSeq = (renameJournalSeq + 1) % 1_000_000;
    const journalPath = join(
        ROUTERS_DIR,
        `${RENAME_JOURNAL_PREFIX}${Date.now().toString(36)}${renameJournalSeq.toString(36)}`
    );
    /** @type {string | null} */
    let previous = null;
    try {
        previous = await readFile(fromFile, "utf8");
    } catch {
        /* the old name is already gone: the rename degrades into a create */
    }
    await fsWriteFile(journalPath, JSON.stringify({ from, to, content: json, previous }), "utf8");
    let landed = false;
    try {
        if (previous === null) {
            await writeAtomic(toFile, json);
        } else {
            // Stage the new content on the old path, then one atomic move swaps
            // the name. rename() (uv_rename) replaces an existing target with
            // POSIX semantics on Windows too.
            await writeAtomic(fromFile, json);
            await fsRename(fromFile, toFile);
        }
        landed = true;
    } finally {
        // No explicit rethrow: finally lets the original fs error propagate (a
        // 500-class failure per #108; the #124 contract reserves ClientError for
        // caller-fixable 400s), while cleanup below always runs.
        if (landed) {
            await unlink(journalPath).catch(() => {});
        } else {
            let staged = false;
            try {
                staged = (await readFile(fromFile, "utf8")) === json;
            } catch {
                /* the old file is gone: nothing to restore under the old name */
            }
            if (staged && typeof previous === "string") {
                await writeAtomic(fromFile, previous).catch(() => {});
            }
            await unlink(journalPath).catch(() => {});
        }
    }
}

// Issue #898: disk-backed routing decision history (persistence/history-store
// .mjs). Wraps the pure in-memory tracker (persistence/history.mjs, #786) with
// atomic persistence: every append rewrites routing-history.json via the same
// writeAtomic tmp+rename path routing.json uses, restore() re-seeds the log at
// boot, and a corrupt file is quarantined (#843 pattern) instead of crashing.
//
// Coverage required by the issue: persistence round-trip, the cap (FIFO),
// restoration after a "restart" (a fresh store over the same file), and
// tolerance of corrupt/tampered input.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

// Isolation before the import so paths.mjs resolves ARTIFACT_DIR to a temp dir
// (same pattern as routing-history-metrics.test.mjs).
const home = await mkdtemp(join(tmpdir(), "model-router-898-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });

const {
    createPersistentRoutingHistory,
    resolveRoutingHistoryMaxEntries,
    ROUTING_HISTORY_MAX_ENTRIES,
} = await import("../persistence/history-store.mjs");

/** Fresh history file inside the throwaway home (one per test, no sharing). */
let fileSeq = 0;
function nextFile() {
    fileSeq += 1;
    return join(artifacts, `routing-history-${fileSeq}.json`);
}

after(async () => {
    await removeTempDir(home);
});

test("la persistencia round-trip: append + flush sobrevive a un reinicio (restore)", async () => {
    const file = nextFile();
    const first = createPersistentRoutingHistory({ max: 100, file });
    first.append({ event: "router-save", router: "alpha" });
    first.append({ event: "router-apply", router: "alpha" });
    first.append({ event: "routing-undo" });
    await first.flush();

    // The file on disk holds exactly the capped log, version 1 + entries.
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    assert.equal(onDisk.version, 1);
    assert.deepEqual(onDisk.entries.map((e) => e.event), ["router-save", "router-apply", "routing-undo"]);
    assert.equal(onDisk.entries[0].router, "alpha");
    assert.ok(Number.isFinite(Date.parse(onDisk.entries[0].at)), "entries carry ISO timestamps");

    // A "restart": a brand-new store over the same file restores the log.
    const second = createPersistentRoutingHistory({ max: 100, file });
    const restored = await second.restore();
    assert.equal(restored, 3, "restore re-seeds every persisted entry");
    assert.deepEqual(second.snapshot().history, onDisk.entries, "the restored log matches what was persisted");
});

test("el cap FIFO: solo las entradas más recientes sobreviven en memoria y en disco", async () => {
    const file = nextFile();
    const store = createPersistentRoutingHistory({ max: 3, file });
    for (let i = 0; i < 6; i += 1) store.append({ event: `router-save-${i}` });
    await store.flush();

    const snap = store.snapshot();
    assert.equal(snap.history.length, 3, "the in-memory log never exceeds the cap");
    assert.deepEqual(snap.history.map((e) => e.event), ["router-save-3", "router-save-4", "router-save-5"], "FIFO drops the oldest");
    assert.equal(snap.persistence.cap, 3);
    assert.equal(snap.persistence.entries, 3);

    const onDisk = JSON.parse(await readFile(file, "utf8"));
    assert.equal(onDisk.entries.length, 3, "the persisted log is capped too");
    assert.deepEqual(onDisk.entries.map((e) => e.event), ["router-save-3", "router-save-4", "router-save-5"]);
});

test("restore aplica el cap: un archivo inflado conserva solo las más recientes", async () => {
    const file = nextFile();
    const entries = Array.from({ length: 10 }, (_, i) => ({
        at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        event: `router-save-${i}`,
        router: "",
    }));
    await writeFile(file, JSON.stringify({ version: 1, entries }, null, 2));

    const store = createPersistentRoutingHistory({ max: 4, file });
    await store.restore();
    const { history } = store.snapshot();
    assert.equal(history.length, 4, "a bloated file can never grow the log past the cap");
    assert.deepEqual(history.map((e) => e.event), ["router-save-6", "router-save-7", "router-save-8", "router-save-9"], "the newest entries survive");
});

test("el archivo corrupto se cuarentena (.corrupt) y el historial arranca vacío", async () => {
    const file = nextFile();
    const garbage = "{ this is not json {{{";
    await writeFile(file, garbage);

    const store = createPersistentRoutingHistory({ max: 10, file });
    const restored = await store.restore();
    assert.equal(restored, 0, "a corrupt file seeds nothing");
    assert.deepEqual(store.snapshot().history, [], "the log starts empty — never a crash");

    // The #843 quarantine: the corrupt bytes are preserved next to the log.
    const quarantined = await readFile(`${file}.corrupt`, "utf8");
    assert.equal(quarantined, garbage, "the corrupt bytes survive in the .corrupt copy");

    // After the quarantine, appends work normally and overwrite the live file.
    store.append({ event: "router-save", router: "beta" });
    await store.flush();
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(onDisk.entries.map((e) => e.router), ["beta"], "the store keeps working after quarantine");
});

test("entradas malformadas se descartan y los campos no blanclistados no se cuelan", async () => {
    const file = nextFile();
    const tampered = {
        version: 1,
        entries: [
            { at: "2026-01-01T00:00:00.000Z", event: "router-save", router: "ok" },
            { at: "2026-01-01T00:00:01.000Z", event: "router-save", router: "ok", error: "raw provider error text" },
            { at: 42, event: "router-save" }, // non-string at
            "not an object",
            { event: "router-save", router: 7 }, // non-string router
        ],
        extra: { leaked: "anything" },
    };
    await writeFile(file, JSON.stringify(tampered));

    const store = createPersistentRoutingHistory({ max: 10, file });
    await store.restore();
    const { history } = store.snapshot();
    assert.equal(history.length, 2, "only the two well-formed triples survive");
    assert.deepEqual(Object.keys(history[0]).sort(), ["at", "event", "router"], "no extra fields smuggled in");
    assert.deepEqual(Object.keys(history[1]).sort(), ["at", "event", "router"], "the raw error field is dropped, the entry kept");
    assert.ok(history.every((e) => e.router === "ok"), "non-string fields never survive");
    assert.ok(!JSON.stringify(history).includes("raw provider error text"), "the raw error text is gone");
});

test("JSON válido con entries no-array se cuarentena como corrupto", async () => {
    const file = nextFile();
    await writeFile(file, JSON.stringify({ version: 1, entries: "nope" }));

    const store = createPersistentRoutingHistory({ max: 10, file });
    assert.equal(await store.restore(), 0);
    await readFile(`${file}.corrupt`, "utf8"); // quarantine exists — no throw
});

test("el archivo ausente es el primer arranque normal (0 entradas)", async () => {
    const store = createPersistentRoutingHistory({ max: 10, file: nextFile() });
    assert.equal(await store.restore(), 0);
});

test("snapshot expone la persistencia solo con el basename — nunca la ruta absoluta", async () => {
    const file = nextFile();
    const store = createPersistentRoutingHistory({ max: 5, file });
    store.append({ event: "router-save" });
    await store.flush();
    const snap = store.snapshot();
    assert.deepEqual(snap.persistence, { persisted: true, entries: 1, cap: 5, file: `routing-history-${fileSeq}.json` });
    const json = JSON.stringify(snap);
    assert.ok(!json.includes(home), "the absolute path never leaves the snapshot");
});

test("resolveRoutingHistoryMaxEntries: override > env > default 500 con aviso", () => {
    assert.equal(resolveRoutingHistoryMaxEntries(7), 7);
    assert.equal(resolveRoutingHistoryMaxEntries(ROUTING_HISTORY_MAX_ENTRIES), 500);
    assert.equal(ROUTING_HISTORY_MAX_ENTRIES, 500, "the issue fixes the default cap at 500");

    const prev = process.env.ROUTING_HISTORY_MAX_ENTRIES;
    try {
        process.env.ROUTING_HISTORY_MAX_ENTRIES = "42";
        assert.equal(resolveRoutingHistoryMaxEntries(), 42, "the env override wins");
        process.env.ROUTING_HISTORY_MAX_ENTRIES = "0";
        assert.equal(resolveRoutingHistoryMaxEntries(), 500, "non-positive falls back to the default");
        process.env.ROUTING_HISTORY_MAX_ENTRIES = "abc";
        assert.equal(resolveRoutingHistoryMaxEntries(), 500, "invalid falls back to the default");
    } finally {
        if (prev === undefined) delete process.env.ROUTING_HISTORY_MAX_ENTRIES;
        else process.env.ROUTING_HISTORY_MAX_ENTRIES = prev;
    }
});

test("un fallo al persistir no rompe el append en memoria (best effort)", async () => {
    // A directory as the target file makes every writeAtomic fail (EISDIR);
    // the mutation must still land in memory and degrade to a generic warning
    // — never a throw, never the server error channel.
    const dir = join(artifacts, "not-a-file");
    await mkdir(dir, { recursive: true });
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (msg) => warnings.push(String(msg));
    try {
        const store = createPersistentRoutingHistory({ max: 10, file: dir });
        store.append({ event: "router-save", router: "gamma" });
        await store.flush();
        assert.equal(store.snapshot().history.length, 1, "the in-memory log keeps working");
        assert.ok(warnings.some((w) => w.includes("routing history persist failed")), "the persist failure degrades to a warning");
    } finally {
        console.warn = origWarn;
    }
});

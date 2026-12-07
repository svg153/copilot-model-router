// Issue #310: error recovery of the routing.json persistence layer under disk
// I/O failures (disk full = ENOSPC, permission denied = EACCES/EPERM, a failed
// atomic rename, and a missing target directory).
//
// The failures are simulated deterministically through the test-only fs-fault
// seam of persistence/atomic-write.mjs (gated behind COPILOT_ROUTER_FS_INJECTION
// === "1", #198), which #310 extended so an armed failure can carry a specific
// errno instead of the original EIO. Nothing here depends on the real OS: the
// tests fill no disks and revoke no ACLs, so they are CI-safe and never need
// admin rights.
//
// Contract under test (read from routing-persistence.mjs / atomic-write.mjs,
// not assumed):
//   * A disk write goes through writeAtomic (unique tmp + rename), so a failing
//     step never leaves a half-written routing.json — the previous file survives
//     byte-for-byte and the failed write never lands.
//   * The errno propagates to the caller (saveRouting/resetRouting do not swallow
//     it), so the HTTP layer can report it; the module itself never crashes.
//   * writeAtomic's finally removes its own tmp, so a failure strands no *.tmp.
//   * undoRouting stays a normal, non-system error after a failed save: the on-disk
//     state is consistent, so undo either restores the last good value or raises a
//     400 ClientError — never an EIO/ENOSPC/EACCES crash.
//
// This file deliberately covers ONLY I/O-failure recovery. The #305 integration
// suites (server-routes / server-sse / server-persistence) exercise the happy
// HTTP round-trips; the crash-recovery suite (#180) exercises the routers rename
// journal. Neither touches these routing.json errno cases, so there is no overlap.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir, retryTransientFs } from "./suite-helpers.mjs";

// --- throwaway COPILOT_HOME, set before the persistence module is imported ----
const home = await mkdtemp(join(tmpdir(), "model-router-310-"));
process.env.COPILOT_HOME = home;
// #198: the seam is inert unless this flag is on; #310 needs it armed.
process.env.COPILOT_ROUTER_FS_INJECTION = "1";
// Keep the fast (writeFile + rename) path so the writeFile seam sees the tmp
// write; the fsync path opens a FileHandle the seam does not wrap.
delete process.env.COPILOT_ROUTER_FSYNC;

const artifacts = join(home, "extensions", "model-router", "artifacts");
const routingFile = join(artifacts, "routing.json");
const routingBakFile = `${routingFile}.bak`;
await mkdir(artifacts, { recursive: true });

const routing = await import("../routing.mjs");
const { injectFsFailure, clearInjectedFsFailure } = await import("../routing-persistence.mjs");
const { writeAtomic } = await import("../persistence/atomic-write.mjs");

const stubCatalog = {
    providers: [
        {
            id: "custom",
            name: "custom",
            models: [
                { id: "custom/plan", label: "Plan", vendor: "custom", tier: "mid" },
                { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
            ],
        },
    ],
    source: "fallback",
    fetchedAt: "2026-12-05T00:00:00.000Z",
};

// A valid seed document that parseRouting accepts (so backupRouting snapshots it).
const SEED_A = `${JSON.stringify({
    version: 1,
    roles: { plan: { model: "custom/plan", effort: "high" } },
    subagents: { agents: {} },
}, null, 2)}\n`;

function isRoutingTmp(path) {
    return typeof path === "string" && path.startsWith(routingFile) && path.endsWith(".tmp");
}

async function seed(raw = SEED_A) {
    // Real-fs happy path: retry on the transient Windows locks an antivirus or
    // the indexer can leave behind (#634). The injected-failure calls below are
    // NOT wrapped — their errno is the assertion under test.
    await retryTransientFs(() => rm(routingBakFile, { force: true }));
    await retryTransientFs(() => writeFile(routingFile, raw, "utf8"));
}

async function tmpLeftovers(dir) {
    try {
        const files = await readdir(dir);
        return files.filter((f) => f.endsWith(".tmp"));
    } catch {
        return [];
    }
}

async function routingModel() {
    const raw = await retryTransientFs(() => readFile(routingFile, "utf8"));
    return JSON.parse(raw).roles.plan.model;
}

before(() => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    routing.setDefaultCatalogLoader(null);
    clearInjectedFsFailure();
    delete process.env.COPILOT_ROUTER_FS_INJECTION;
    await removeTempDir(home);
});

// ---------------------------------------------------------------------------
// 1) ENOSPC at the tmp write (disk full): the write never starts, the previous
//    file is preserved, the errno propagates, and no tmp is stranded.
// ---------------------------------------------------------------------------
test("saveRouting ENOSPC (disk full): rechazo con código, routing.json intacto, sin tmp", async () => {
    await seed();
    injectFsFailure("writeFile", isRoutingTmp, { code: "ENOSPC" });

    await assert.rejects(
        () => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } }),
        (err) => {
            assert.equal(err.code, "ENOSPC", "el errno del disco lleno llega al llamante");
            assert.ok(err.message, "el error lleva un mensaje legible");
            return true;
        }
    );
    clearInjectedFsFailure();

    assert.equal(await routingModel(), "custom/plan", "el valor previo sobrevive: C nunca aterrizó");
    const rawAfter = await readFile(routingFile, "utf8");
    assert.doesNotThrow(() => JSON.parse(rawAfter), "routing.json sigue siendo JSON válido");
    assert.deepEqual(await tmpLeftovers(artifacts), [], "el finally retiró su tmp");
});

// ---------------------------------------------------------------------------
// 2) EACCES at the commit rename (permission denied on the swap): the tmp was
//    written but never renamed, so the live file keeps its old bytes and the
//    tmp is cleaned up.
// ---------------------------------------------------------------------------
test("saveRouting EACCES (permiso denegado en rename): swap bloqueado, versión previa preservada", async () => {
    await seed();
    injectFsFailure("rename", isRoutingTmp, { code: "EACCES" });

    await assert.rejects(
        () => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } }),
        (err) => {
            assert.equal(err.code, "EACCES");
            return true;
        }
    );
    clearInjectedFsFailure();

    assert.equal(await routingModel(), "custom/plan", "el rename fallido no tocó el fichero vivo");
    assert.deepEqual(await tmpLeftovers(artifacts), [], "sin tmp huérfano tras el rename denegado");
});

// ---------------------------------------------------------------------------
// 3) EPERM at the rename (transient Windows lock): same degradation contract,
//    no corruption, retryable.
// ---------------------------------------------------------------------------
test("saveRouting EPERM (lock transitorio en rename): degrada sin corromper", async () => {
    await seed();
    injectFsFailure("rename", isRoutingTmp, { code: "EPERM" });

    await assert.rejects(
        () => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } }),
        (err) => {
            assert.equal(err.code, "EPERM");
            return true;
        }
    );
    clearInjectedFsFailure();

    assert.equal(await routingModel(), "custom/plan");
    // The failed attempt left the state clean, so a retry with no injection lands.
    await retryTransientFs(() => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } }));
    assert.equal(await routingModel(), "custom/flash", "tras el fallo transitorio, un reintento sano persiste");
    assert.deepEqual(await tmpLeftovers(artifacts), []);
});

// ---------------------------------------------------------------------------
// 4) resetRouting under a failed rename keeps the current routing.json.
// ---------------------------------------------------------------------------
test("resetRouting con rename fallido: conserva el routing.json previo (no resetea a medias)", async () => {
    await seed();
    injectFsFailure("rename", isRoutingTmp, { code: "EACCES" });

    await assert.rejects(() => routing.resetRouting(), (err) => err.code === "EACCES");
    clearInjectedFsFailure();

    assert.equal(await routingModel(), "custom/plan", "el reset no pudo aplicar los defaults sobre el rename bloqueado");
    assert.deepEqual(await tmpLeftovers(artifacts), [], "sin tmp huérfano tras el reset fallido");
});

// ---------------------------------------------------------------------------
// 5) undoRouting stays consistent after a failed save: routing.json is never
//    corrupt, and undo raises a graceful 400 (nothing to undo), never a raw
//    system errno. backupRouting copies the current file before the atomic
//    write, so a write that fails leaves the live file and its backup equal.
// ---------------------------------------------------------------------------
test("undoRouting tras un save fallido: sin cuelgue, sin errno de sistema, solo un 400 controlado", async () => {
    await seed();
    // Un save sano primero: fija una versión previa real y su backup.
    await retryTransientFs(() => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } }));

    // Ahora un save que falla con ENOSPC sobre la tmp.
    injectFsFailure("writeFile", isRoutingTmp, { code: "ENOSPC" });
    await assert.rejects(
        () => routing.saveRouting({ roles: { plan: { model: "custom/plan" } } }),
        (err) => err.code === "ENOSPC"
    );
    clearInjectedFsFailure();

    assert.equal(await routingModel(), "custom/flash", "el save fallido no cambió el fichero vivo");
    const raw5 = await readFile(routingFile, "utf8");
    assert.doesNotThrow(() => JSON.parse(raw5));

    // Undo tras el fallo: la escritura atómica no dejó rastro, así que el backup
    // iguala al fichero vivo (backupRouting refrescó el backup antes de fallar).
    // El contrato correcto es un ClientError 400 "nada que deshacer", jamás un
    // errno de sistema propagado desde el undo.
    await assert.rejects(() => routing.undoRouting(), (err) => {
        assert.notEqual(err.code, "EIO", "undo no propaga un errno de sistema");
        assert.notEqual(err.code, "ENOSPC");
        assert.ok(!["EACCES", "EPERM"].includes(err.code));
        // La fachada no pone status (lo asigna la capa HTTP); lo que importa aquí
        // es que sea un ClientError gestionado, no un fallo de I/O sin control.
        assert.equal(err.constructor.name, "ClientError", "undo reporta un ClientError, no un errno");
        assert.match(err.message, /deshacer|ya está en esa versi/i);
        return true;
    });
    assert.equal(await routingModel(), "custom/flash", "tras el undo fallido el fichero sigue íntegro");
});

// ---------------------------------------------------------------------------
// 6) Control: undo still restores a genuinely older version, proving the seam
//    changes nothing on the normal path.
// ---------------------------------------------------------------------------
test("undoRouting normal restaura la versión previa (el seam no altera el camino sano)", async () => {
    await seed();
    await retryTransientFs(() => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } })); // A→B
    const out = await retryTransientFs(() => routing.undoRouting()); // B→A
    assert.equal(out.roles.plan.model, "custom/plan", "undo devolvió el valor original");
    assert.equal(await routingModel(), "custom/plan", "y lo dejó en disco");
});

// ---------------------------------------------------------------------------
// 7) Missing target directory: writeAtomic surfaces ENOENT without crashing or
//    leaving a partial file (the tmp write fails before any rename can run).
// ---------------------------------------------------------------------------
test("writeAtomic sobre directorio inexistente: ENOENT limpio, sin fichero creado", async () => {
    const ghostDir = join(home, "no-existe-310");
    const target = join(ghostDir, "routing.json");

    await assert.rejects(
        () => writeAtomic(target, SEED_A),
        (err) => {
            assert.equal(err.code, "ENOENT", "el fallo de ruta inexistente se propaga como ENOENT");
            return true;
        }
    );

    let created = true;
    try {
        await readdir(ghostDir);
    } catch (err) {
        created = false;
        assert.equal(err.code, "ENOENT", "el directorio jamás se creó");
    }
    assert.equal(created, false, "writeAtomic no crea el directorio padre ni deja un fichero parcial");
});

// ---------------------------------------------------------------------------
// 8) #639: undoRouting's swap-back of the replaced file into routing.json.bak
//    goes through writeAtomic (tmp + rename), so a failure mid-.bak-write — the
//    commit rename of its tmp — leaves the previous backup byte-for-byte intact
//    instead of a truncated file, and the on-disk state stays consistent: the
//    live file was already restored, and the untouched backup makes the next
//    undo a graceful 400 rather than a corrupt-backup error.
// ---------------------------------------------------------------------------
test("undoRouting con fallo a mitad del .bak: el backup previo sobrevive íntegro (#639)", async () => {
    await seed(); // A on disk
    await retryTransientFs(() => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } })); // A→B, bak=A
    const bakBefore = await retryTransientFs(() => readFile(routingBakFile, "utf8"));

    // The atomic .bak write uses a unique tmp next to the target; fail its commit
    // rename. Without the #639 fix (direct writeFile) no tmp/rename exists for
    // the .bak, the arm never fires, and the assertions below fail.
    const isBakTmp = (p) => typeof p === "string" && p.startsWith(routingBakFile) && p.endsWith(".tmp");
    injectFsFailure("rename", isBakTmp, { code: "EACCES" });
    await assert.rejects(() => routing.undoRouting(), (err) => {
        assert.equal(err.code, "EACCES", "el errno del rename denegado llega al llamante");
        return true;
    });
    clearInjectedFsFailure();

    const bakAfter = await retryTransientFs(() => readFile(routingBakFile, "utf8"));
    assert.equal(bakAfter, bakBefore, "el backup previo se preservó byte a byte");
    assert.doesNotThrow(() => JSON.parse(bakAfter), "el backup sigue siendo JSON válido, no truncado");
    assert.deepEqual(await tmpLeftovers(artifacts), [], "el finally retiró la tmp del .bak");

    // Restore posterior consistente: el swap ya había restaurado A en el vivo y
    // el backup intacto también es A, así que el siguiente undo es un 400
    // controlado («ya está en esa versión»), nunca un backup dañado.
    assert.equal(await routingModel(), "custom/plan", "el restore del swap había aterrizado antes del fallo");
    await assert.rejects(() => routing.undoRouting(), (err) => {
        assert.equal(err.constructor.name, "ClientError");
        assert.match(err.message, /deshacer|ya está en esa versi/i);
        return true;
    });
});

// ---------------------------------------------------------------------------
// 9) #198 backward-compat: the new errno option stays behind the env gate, so a
//    real runtime cannot be poisoned by an armed ENOSPC.
// ---------------------------------------------------------------------------
test("sin la env de inyección, un ENOSPC armado es no-op (gate #198 intacto)", async () => {
    await seed();
    delete process.env.COPILOT_ROUTER_FS_INJECTION;
    try {
        injectFsFailure("writeFile", isRoutingTmp, { code: "ENOSPC" });
        await retryTransientFs(() => routing.saveRouting({ roles: { plan: { model: "custom/flash" } } })); // no debe rechazar
        assert.equal(await routingModel(), "custom/flash", "el seam gateado no armó el fallo");
        assert.deepEqual(await tmpLeftovers(artifacts), []);
    } finally {
        process.env.COPILOT_ROUTER_FS_INJECTION = "1";
        clearInjectedFsFailure();
    }
});

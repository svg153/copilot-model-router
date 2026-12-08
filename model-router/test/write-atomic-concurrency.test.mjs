// Issue #685: la concurrencia de la capa de persistencia atómica se probaba de
// forma secuencial (atomic-write.test.mjs cubre secuencias y rachas amplias,
// pero nunca dos escritores lanzados SIMULTÁNEAMENTE sobre la misma ruta con
// payloads distintos e irrepetibles). Aquí se prueba la garantía real:
//
//   writeAtomic(target, data) con dos (o más) escritores concurrentes sobre la
//   MISMA ruta: el fichero final siempre es JSON válido que coincide EXACTO con
//   UNO de los payloads (jamás una mezcla ni un tmp a medio escribir), ningún
//   .tmp queda tirado, y con withRoutingLock las escrituras se serializan sin
//   solapamiento.
//
// El esquema tmp único por escritura (pid + timestamp + counter, #127) es justo
// lo que hace esto inmunizable a la race del tmp compartido: este test falla si
// alguien vuelve a un tmp fijo `target + ".tmp"`.
//
// Aislamiento igual que atomic-write.test.mjs / routers-concurrency.test.mjs:
// COPILOT_HOME se fija a un mkdtemp antes del import; sin servidor HTTP; el
// catálogo se stub-ea para no tocar datos reales.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";
import { writeAtomic } from "../persistence/atomic-write.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-685-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
await writeFile(
    join(artifacts, "routing.json"),
    JSON.stringify({
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "high" } },
        subagents: { agents: {} },
    })
);

const routing = await import("../routing.mjs");
const { ROUTING_LOCK_FILE } = routing;

const ROUTING_FILE = join(artifacts, "routing.json");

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

before(async () => {
    routing.setDefaultCatalogLoader(async () => stubCatalog);
});

after(async () => {
    await removeTempDir(home);
});

/** Windows rechaza un rename concurrente sobre un objetivo bloqueado con estos
 *  errnos transitorios; lo que NO puede pasar nunca es corruptación ni ENOENT
 *  sobre un tmp compartido (mismo criterio que atomic-write.test.mjs). */
const TRANSIENT = new Set(["EPERM", "EBUSY", "EACCES", "ENFILE", "EMFILE", "ENOSPC"]);

function assertTransientOnly(results) {
    for (const r of results.filter((x) => x.status === "rejected")) {
        const code = r.reason?.code ?? "";
        assert.ok(
            TRANSIENT.has(code),
            `expected a transient fs lock failure, got ${code || r.reason?.message}`
        );
    }
}

async function tmpLeftovers(dir) {
    let files = [];
    try {
        files = await readdir(dir);
    } catch {
        return [];
    }
    return files.filter((f) => f.endsWith(".tmp"));
}

/** Payload válido y único por llamada: cualquier mezcla o tmp parcial queda
 *  detectable porque el fichero final debe coincidir EXACTO con uno de ellos. */
function payload(marker) {
    return JSON.stringify(
        {
            version: 1,
            marker,
            padding: randomBytes(256).toString("hex"),
        },
        null,
        2
    ) + "\n";
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// ---------------------------------------------------------------------------
// 1) writeAtomic: dos escritores simultáneos, misma ruta, payloads distintos.
// ---------------------------------------------------------------------------

test("writeAtomic con dos escritores concurrentes: el final coincide exacto con UN payload, sin mezclas ni tmp", async () => {
    const dir = join(home, "race-direct");
    await mkdir(dir, { recursive: true });
    const target = join(dir, "contended.json");

    // 20 rondas con payloads aleatorios distintos: la race del tmp compartido
    // (writeFile sobre un `target.tmp` fijo) se manifestaría aquí como un tmp a
    // medio escribir renombrado sobre el fichero vivo, o un ENOENT.
    for (let round = 0; round < 20; round++) {
        const a = payload(`A-${round}`);
        const b = payload(`B-${round}`);
        const results = await Promise.allSettled([
            writeAtomic(target, a),
            writeAtomic(target, b),
        ]);
        // En Windows un rename concurrente sobre el mismo destino puede fallar
        // con EPERM/EBUSY transitorio (mismo criterio que atomic-write.test.mjs);
        // lo que no puede pasar nunca es corruptación: al menos un payload
        // aterriza y el fichero final es EXACTO uno de ellos.
        assertTransientOnly(results);
        assert.ok(
            results.some((r) => r.status === "fulfilled"),
            `ronda ${round}: al menos un escritor aterriza`
        );
        const final = await readFile(target, "utf8");
        assert.ok(
            final === a || final === b,
            `ronda ${round}: el fichero final es EXACTAMENTE uno de los payloads (ni mezcla ni tmp parcial)`
        );
        // JSON.parse no debe lanzar: nunca queda un fichero truncado.
        assert.doesNotThrow(() => JSON.parse(final));
    }
    assert.deepEqual(await tmpLeftovers(dir), [], "ningún .tmp tirado tras 20 rondas de carrera");
});

test("writeAtomic con 8 escritores concurrentes sobre la misma ruta: gana uno, sin restos", async () => {
    const dir = join(home, "race-storm");
    await mkdir(dir, { recursive: true });
    const target = join(dir, "storm.json");
    const payloads = Array.from({ length: 8 }, (_, i) => payload(`S-${i}`));
    const results = await Promise.allSettled(payloads.map((p) => writeAtomic(target, p)));
    // Renames concurrentes: rechazos solo transitorios (EPERM/EBUSY en Windows),
    // nunca ENOENT de un tmp compartido ni corruptela.
    assertTransientOnly(results);
    assert.ok(results.some((r) => r.status === "fulfilled"), "al menos un escritor aterriza");
    const final = await readFile(target, "utf8");
    assert.ok(payloads.includes(final), "el fichero final es EXACTAMENTE el payload de uno de los escritores");
    assert.deepEqual(await tmpLeftovers(dir), [], "sin .tmp tras la tormenta");
});

// ---------------------------------------------------------------------------
// 2) saveRouting (routing.json) y writeRoutingDocument (import): dos
//    escritores simultáneos sobre el fichero vivo.
// ---------------------------------------------------------------------------

test("dos saveRouting concurrentes: routing.json final válido y coherente con UNO de los patches", async () => {
    const results = await Promise.allSettled([
        routing.saveRouting({ roles: { plan: { model: "custom/flash" } } }),
        routing.saveRouting({ roles: { plan: { model: "custom/plan" } } }),
    ]);
    assert.ok(results.some((r) => r.status === "fulfilled"), "al menos un save persiste");
    assertTransientOnly(results);
    const raw = await readFile(ROUTING_FILE, "utf8");
    const doc = JSON.parse(raw); // lanza si un tmp a medio escribir aterrizó sobre el vivo
    assert.ok(
        ["custom/flash", "custom/plan"].includes(doc.roles?.plan?.model),
        "routing.json refleja el patch de UNO de los escritores, nunca una mezcla"
    );
    assert.deepEqual(await tmpLeftovers(artifacts), [], "sin .tmp en artifacts");
});

test("dos writeRoutingDocument (import) concurrentes: el documento final es EXACTAMENTE uno de los importados", async () => {
    const docA = {
        version: 1,
        roles: { plan: { model: "custom/flash", effort: "high" } },
        subagents: { agents: {} },
    };
    const docB = {
        version: 1,
        roles: { plan: { model: "custom/plan", effort: "medium" } },
        subagents: { agents: {} },
    };
    const results = await Promise.allSettled([
        routing.writeRoutingDocument(docA),
        routing.writeRoutingDocument(docB),
    ]);
    assert.ok(results.some((r) => r.status === "fulfilled"), "al menos un import persiste");
    assertTransientOnly(results);
    const doc = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    const pair = [
        { model: "custom/flash", effort: "high" },
        { model: "custom/plan", effort: "medium" },
    ];
    assert.ok(
        pair.some((p) => doc.roles?.plan?.model === p.model && doc.roles?.plan?.effort === p.effort),
        "el documento importado final es EXACTAMENTE uno de los dos (model+effort coherentes, sin mezcla)"
    );
    assert.deepEqual(await tmpLeftovers(artifacts), [], "sin .tmp tras la race de imports");
});

// ---------------------------------------------------------------------------
// 3) withRoutingLock: dos escritores concurrentes SERIALIZADOS sin corruptela.
// ---------------------------------------------------------------------------

test("withRoutingLock serializa dos writers concurrentes: sin solapamiento y sin corruptela en el destino", async () => {
    await rm(ROUTING_LOCK_FILE, { force: true });
    const dir = join(home, "race-locked");
    await mkdir(dir, { recursive: true });
    const target = join(dir, "locked.json");
    let active = 0;
    let maxActive = 0;

    const writer = (marker) =>
        routing.withRoutingLock(async () => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            // Ventana deliberada: si el lock no serializara, ambos tareas
            // estarían aquí a la vez y el fichero final sería una mezcla.
            await writeAtomic(target, payload(marker));
            await sleep(30);
            active -= 1;
            return marker;
        });

    const [m1, m2] = await Promise.all([writer("L-1"), writer("L-2")]);
    assert.notEqual(m1, m2);
    assert.equal(maxActive, 1, "las dos tareas con lock nunca se solapan: el lock serializa");
    const final = JSON.parse(await readFile(target, "utf8"));
    assert.ok(["L-1", "L-2"].includes(final.marker), "el destino final es el de UN writer, no una mezcla");
    assert.deepEqual(await tmpLeftovers(dir), [], "sin .tmp tras la serialización con lock");
    let lockExists = true;
    await readFile(ROUTING_LOCK_FILE, "utf8").catch(() => { lockExists = false; });
    assert.equal(lockExists, false, "el lock se libera tras la última escritura");
});

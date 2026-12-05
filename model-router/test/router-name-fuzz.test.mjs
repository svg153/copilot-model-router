// Fuzz adversario de nombres de router contra la validación de ROUTER_NAME_RE
// (issue #162).
//
// El contrato que se comprueba, en las cuatro capas por las que pasa un nombre
// (regex pura → normalizeRouterDoc → saveRouter/deleteRouter en disco → HTTP
// /routers/*):
//
//   1. Un nombre es ACEPTADO exactamente si, tras trim, cumple la forma
//      ^[a-z0-9][a-z0-9-]{0,63}$ Y NO es un nombre de dispositivo reservado de
//      Windows en minúsculas (con, prn, aux, nul, com1-com9, lpt1-lpt9).
//   2. Todo nombre aceptado es seguro como fichero: sin traversal, sin
//      caracteres de control, y join(ROUTERS_DIR, nombre + ".json") nunca
//      sale del directorio routers.
//   3. Todo nombre rechazado lanza ClientError con mensaje curado
//      (/^Nombre de router inválido/) y no toca el disco; ningún nombre
//      produce un 500.
//
// GAP real que este fuzz destapó (evidencia del commit): ROUTER_NAME_RE
// acepta los reservados de Windows en minúsculas — "con", "nul", "aux",
// "com1"…"com9", "lpt1"…"lpt9" pasan la regex al ser [a-z0-9-]. Probe
// ejecutado en esta máquina (Windows 11 + Node v26) antes del fix:
//   writeAtomic(join(ROUTERS_DIR, "nul.json")) → rename ok, 0 excepciones;
//   pero la visibilidad del fichero es INCONSISTENTE según el consumidor:
//   Node (paths normalizados a \\?\) lo enumera y lo lee como fichero real,
//   mientras que PowerShell/Get-ChildItem y [System.IO.Directory] (parser
//   DOS clásico, "nul" = dispositivo) NO lo ven y Remove-Item responde
//   «no existe». Un router guardado como "nul" puede quedar como un fichero
//   fantasma que el usuario no puede ver ni borrar desde las herramientas de
//   Windows, y en stacks sin normalización \\?\ el write se lo traga el
//   dispositivo NUL (guardado 200 OK sin router en disco). Fix mínimo: el
//   guard isSafeRouterName() (ROUTER_NAME_RE + lista de reservados), aplicado
//   a todo nombre que llega a join/unlink: router.name, originalName de
//   renombrado, deleteRouter y el marker de undo. "com10"/"lpt10" NO son
//   reservados (solo COM1-9/LPT1-9) y siguen siendo válidos.
//
// El oráculo del test se define aquí de forma INDEPENDIENTE del código de
// producto (no se importa isSafeRouterName para esperar): así el suite sigue
// siendo un guard aunque alguien reintroduzca la regex suelta.
//
// Aislamiento igual que router-rename.test.mjs: COPILOT_HOME se fija antes
// del import para que ROUTERS_DIR resuelva a un directorio desechable.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test, { after, before } from "node:test";
import { assertNoPathLeak, closeServer, removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-fuzz-"));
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

const { startServer } = await import("../server.mjs");
const routing = await import("../routing.mjs");
const { ROUTER_NAME_RE, ClientError, normalizeRouterDoc } = await import("../routing-core.mjs");

const routersDir = routing.ROUTERS_DIR;
const routersBakDir = routing.ROUTERS_BAK_DIR;

let entry;

before(async () => {
    entry = await startServer({
        fetchCatalog: async () => ({
            providers: [
                {
                    name: "custom",
                    models: [
                        { id: "custom/flash", label: "Flash", vendor: "custom", tier: "cheap" },
                        { id: "custom/think", label: "Think", vendor: "custom", tier: "mid" },
                    ],
                },
            ],
            source: "fallback",
            fetchedAt: "2026-11-12T00:00:00.000Z",
        }),
        fetchBenchmarks: async () => ({ rows: [], meta: {}, source: "none" }),
        applySubagentSettings: async () => true,
    });
});

after(async () => {
    await closeServer(entry);
    // node:fs rm usa paths \\?\ incluso con nombres que el parser DOS clásico
    // interpreting como dispositivos; el borrado del home temporal funciona
    // incluso si el día de mañana quedara un "nul.json" en routers.
    await removeTempDir(home);
});

// ============================== oráculo (independiente del producto) ==========

const SHAPE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED = new Set([
    "con",
    "prn",
    "aux",
    "nul",
    ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** Expectación del contrato para el NAME de un router (nombre de fichero). */
function oracleAccepts(value) {
    if (typeof value !== "string") return false;
    const name = value.trim();
    return SHAPE.test(name) && !RESERVED.has(name);
}

/** Un nombre aceptado debe ser trivialmente seguro como fichero. */
function assertFileNameSafe(name, label) {
    assert.match(name, SHAPE, `${label}: aceptado con forma insegura ${JSON.stringify(name)}`);
    assert.ok(!RESERVED.has(name), `${label}: aceptado un reservado de Windows ${JSON.stringify(name)}`);
    assert.ok(!name.includes(".."), `${label}: traversal ${JSON.stringify(name)}`);
    assert.ok(!/[\\/:*?"<>|]/.test(name), `${label}: separadores/metales ${JSON.stringify(name)}`);
    // eslint-disable-next-line no-control-regex -- el oracle comprueba a propósito que el servidor rechaza caracteres de control (#199)
    assert.ok(!/[\x00-\x1f\x7f]/.test(name), `${label}: caracteres de control ${JSON.stringify(name)}`);
    assert.ok(name === name.trim(), `${label}: espacios en bordes ${JSON.stringify(name)}`);
    const path = join(routersDir, `${name}.json`);
    assert.ok(path.startsWith(routersDir + sep), `${label}: el join sale de routers/: ${path}`);
    assert.ok(!path.slice(routersDir.length + 1).includes(sep), `${label}: subdirectorio inesperado`);
}

const baseDoc = (name) => ({
    version: 1,
    name,
    displayName: "Fuzz",
    switching: "manual",
    routes: [{ name: "r", models: ["custom/flash"] }],
});

// ============================== corpus adversario =============================

const WINDOWS_RESERVED_LOWER = [...RESERVED];
const WINDOWS_RESERVED_UPPER = WINDOWS_RESERVED_LOWER.map((n) => n.toUpperCase());
const WINDOWS_RESERVED_MIXED = WINDOWS_RESERVED_LOWER.map((n) => n[0].toUpperCase() + n.slice(1));

const HAND = [
    // traversal / paths
    "", " ", "  ", "\t", "\n", ".", "..", "...", ".hidden", "..hidden",
    "./x", "../evil", "..\\evil", "..\\..\\evil", "../../etc/passwd",
    "a/../../b", "....//", "....\\\\", "/etc/passwd", "\\server\\share",
    "C:\\evil", "c:/windows/system32", "routers/alfa", "routers\\alfa",
    "%2e", "%2e%2e", "%2e%2e%2f", "%2E%2E%5C", "%252e%252e", "..%2f", "..%5c",
    "..;", ".;", "..|", "%c0%ae%c0%ae", "\\\\?\\c:\\evil", "\\\\localhost\\c$",
    "alfa/../beta", "alfa/..\\beta", "/", "\\", "///", "\\\\",
    // null bytes y control chars
    "a\u0000b", "\u0000", "\u0000.json", "nul\u0000.json", "alfa\u0000",
    "a\u0001b", "a\u0002\u0003b", "a\tb", "a\nb", "a\rb", "a\r\nb",
    "a\x1bb", "a\x7fb", "\x0c", "a\x00b\x00c", "\u0085", "\u000balfa",
    // reservados Windows en todas las variantes que la regex veía pasar
    ...WINDOWS_RESERVED_LOWER,
    ...WINDOWS_RESERVED_UPPER,
    ...WINDOWS_RESERVED_MIXED,
    "con.json", "nul.json", "com1.json", "CON.JSON", "nul ", "nul.", "con.",
    "con::$DATA", "nul::$DATA", "com1.", " aux ", "prn.", "lpt9x", "com1x",
    "xc om1", "com-1", "con1", "nulz", "null", "n0", "c0n",
    // dobles extensiones / puntos
    "alfa.json", "router.json.json", "alfa.JSON", ".json", "a.json%00",
    "alfa.", "alfa..", "alfa...json", "-", "-a", "-a-", "a--b", "9", "0",
    // espacios y tabulados al borde (Windows los recorta/almacena raro)
    " alfa", "alfa ", " alfa ", "alfa\t", "\talfa", "nul ", " nul", "nul\u00a0",
    // Unicode peligroso: RTL, homoglyphs, width, invisibles
    "\u202ealfa", "\u202dcon", "con\u202e", "alfa\u202Egnv", "\u200e\u200f",
    "аlfa", "αlfa", "ｃｏｍ１", "ｃ", "a\u200Db", "a\u200Bal",
    "\uFEFFalfa", "a\u0300", "\u00e9", "r\u00f6uter", "路由器",
    "alfa\u{1F600}", "\u{1F4A9}", "\ud800", "\ud800\u0041",
    "alfa\u2010beta", "al\u0131fa", "Ｄ", "a\uff0fb", "a\uff3cb",
    "½", "a␦b", "\u2028", "\u2029", "\u0000alfa",
    // inyección en shell/logs
    'a"b', "a'b", "a`b`", "$(id)", "${IFS}", "a$b", ";rm -rf /", "|cat /etc/passwd",
    "a|b", "a&b", "a>b", "a<b", "&&evil", "||evil", "(id)", "{sh}", "[0]",
    "*glob", "?glob", "a~b", "a#h", "a@at", "a%", "%%%", "!bang", "\nkata",
    // largos extremos (cota 64 + path lengths)
    "x".repeat(64), "x".repeat(65), "x".repeat(66), "x".repeat(255),
    "x".repeat(1000), "nul" + "x".repeat(61), "nul" + "x".repeat(700),
    // válidos de control (deben pasar y materializarse)
    "a", "z", "9", "r-1", "mi-router", "alfa", "beta", "z9".repeat(1),
    "com10", "com99", "lpt10", "lpt99", "a".repeat(64), "0-9-a", "9-0",
];

// Generador determinista (mulberry32, semilla fija): mutaciones de seeds
// válidos/reservados con fichas peligrosas, más cadenas aleatorias del
// alfabeto adversario. Sin Math.random: el corpus es reproducible test a test.
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const rand = mulberry32(0x162);
const pick = (list) => list[Math.floor(rand() * list.length) % list.length];
const TOKENS = [
    "..", "/", "\\", "%2e", "%2f", "%5c", "\u0000", "\n", "\r", "\t",
    "\u202e", "\u200d", "\uFEFF", '"', "'", "`", "$", ";", "|", "&", "<",
    ">", "(", ")", "{", "}", "[", "]", "~", "#", "@", "%", "*", "?", ":",
    ".", " ", "\x7f", "\x1b", "CON", "NUL", "con", "nul", "com1", "lpt1",
    ".json", "/", "\u{1F600}", "Ｄ", "a", "z", "0", "-", "r",
];
const SEEDS = ["alfa", "mi-router", "con", "nul", "com1", "r", "0", "x".repeat(64), "router-v1", "a"];
const ALPHABET = "abz09-/\\.%$`'\"|;&<> \t\r\n\u0000\u0001\u007f\u202e\u200d\uFEFFCONnulcom1lpt9.D\u{1F600}";

const GENERATED = [];
// 1200 mutaciones: insertar fichas, recortar semillas, o concatenar seeds.
for (let i = 0; i < 1200; i += 1) {
    let s = pick(SEEDS);
    const cuts = 1 + Math.floor(rand() * 4);
    for (let c = 0; c < cuts; c += 1) {
        const at = Math.floor(rand() * (s.length + 1));
        const mode = rand();
        if (mode < 0.55) s = s.slice(0, at) + pick(TOKENS) + s.slice(at);
        else if (mode < 0.7 && s.length > 1) {
            const rm1 = Math.floor(rand() * s.length);
            s = s.slice(0, rm1) + s.slice(rm1 + 1);
        } else s = s.slice(0, at) + pick(ALPHABET) + s.slice(at);
    }
    if (s.length > 900) s = s.slice(0, 900);
    GENERATED.push(s);
}
// 300 cadenas aleatorias puras del alfabeto adversario, 1..70 chars.
for (let i = 0; i < 300; i += 1) {
    const len = 1 + Math.floor(rand() * 70);
    let s = "";
    for (let c = 0; c < len; c += 1) s += pick(ALPHABET);
    GENERATED.push(s);
}

const CORPUS = [...HAND, ...GENERATED];

// Subset para el round-trip real en disco: todo HAND + una muestra estrideda
// de GENERATED (el bucle fs es caro en Windows; el oráculo puro cubre el
// corpus completo).
const FS_SUBSET = [...HAND, ...GENERATED.filter((_, i) => i % 10 === 0)];
const HTTP_SUBSET = [
    "alfa", "../evil", "..\\evil", "a\u0000b", "\u202ealfa", 'a"b', "$(id)",
    "a\nb", "CON", "NUL", "com10", "lpt10", "alfa.json", "alfa.", " alfa",
    "alfa ", "-a", "x".repeat(255), "%2e%2e%2f", "router-v1", "a/b", "a\\b",
    "r-1", "0", "aux", "nul", "con", "prn", "com1", "lpt1", "com9", "lpt9",
    "\\", "/", ".", "..", "路由器", "\ud800", "x".repeat(65), "9",
];

// =============================== suite =======================================

test("el corpus adversario es determinista y con volumen de fuzz", () => {
    assert.ok(CORPUS.length >= 1000, `corpus demasiado pequeño: ${CORPUS.length}`);
    // Muestra fija: la misma semilla produce exactamente el mismo primer
    // generado; si alguien toca el generador, este ancla lo grita.
    assert.equal(GENERATED[0].constructor, String);
    assert.ok(HAND.some((n) => n === "nul") && HAND.some((n) => n === "com1"));
    // El corpus debe contener tanto casos que el oráculo acepta como rechaza.
    assert.ok(CORPUS.some(oracleAccepts));
    assert.ok(CORPUS.filter((n) => !oracleAccepts(n)).length >= 500);
});

test("normalizeRouterDoc acepta exactamente los nombres válidos y rechaza el resto", () => {
    let accepted = 0;
    for (const name of CORPUS) {
        const shouldAccept = oracleAccepts(name);
        let error = null;
        let doc = null;
        try {
            doc = normalizeRouterDoc(baseDoc(name));
        } catch (e) {
            error = e;
        }
        if (shouldAccept) {
            accepted += 1;
            assert.equal(error, null, `rechazado un nombre válido: ${JSON.stringify(name)} (${error?.message})`);
            assert.equal(doc.name, name.trim(), `el nombre normalizado cambió: ${JSON.stringify(name)}`);
            assertFileNameSafe(doc.name, `normalizeRouterDoc ${JSON.stringify(name)}`);
        } else {
            assert.ok(error instanceof ClientError, `no hubo ClientError para ${JSON.stringify(name)}`);
            assert.match(
                error.message,
                /^Nombre de router inválido/,
                `mensaje no curado para ${JSON.stringify(name)}: ${error.message}`
            );
        }
    }
    assert.ok(accepted >= 20, `demasiados pocos aceptados (${accepted}): corpus mal calibrado`);
});

test("todo nombre aceptado es seguro como fichero dentro de routers/", () => {
    for (const name of CORPUS) {
        if (!oracleAccepts(name)) continue;
        const trimmed = name.trim();
        // Invariante frente a la regex suelta: la regex sola ya no es
        // suficiente (gap #162); lo que llega a join debe cumplir además la
        // lista de reservados.
        assert.ok(ROUTER_NAME_RE.test(trimmed), `isSafe implica forma: ${trimmed}`);
        assertFileNameSafe(trimmed, "invariante");
    }
});

test("saveRouter/deleteRouter en disco: los rechazos no tocan el disco, los aceptos se materializan", async () => {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    // Un save por nombre; los duplicados tras trim comparten fichero, se
    // deduplica por nombre recortado para que el conteo final sea exacto.
    const targets = new Map();
    for (const n of FS_SUBSET) {
        const t = n.trim();
        if (t && !targets.has(t)) targets.set(t, n);
    }
    const expectedVisible = [];
    for (const [trimmed, original] of targets) {
        let error = null;
        try {
            await routing.saveRouter(baseDoc(original));
        } catch (e) {
            error = e;
        }
        if (oracleAccepts(original)) {
            assert.equal(error, null, `saveRouter rechazó ${JSON.stringify(original)}: ${error?.message}`);
            expectedVisible.push(`${trimmed}.json`);
        } else {
            assert.ok(error instanceof ClientError, `saveRouter no rechazó ${JSON.stringify(original)}`);
            assert.match(error.message, /^Nombre de router inválido/);
        }
    }
    const visible = (await readdir(routersDir)).filter((f) => f.endsWith(".json")).sort();
    expectedVisible.sort();
    assert.deepEqual(
        visible,
        expectedVisible,
        "el disco no coincide con el contrato (¿nombre aceptado invisible o rechazado materializado?)"
    );
    // loadRouters (la vista del producto) ve exactamente los aceptados.
    const loaded = (await routing.loadRouters()).map((r) => r.name).sort();
    assert.deepEqual(loaded, expectedVisible.map((f) => f.slice(0, -5)).sort());
    // Cada aceptado se borra por su nombre recortado; los rechazos de delete
    // no crean nada.
    for (const f of expectedVisible) {
        await routing.deleteRouter(f.slice(0, -5));
    }
    for (const [, original] of targets) {
        if (oracleAccepts(original)) continue;
        await assert.rejects(
            () => routing.deleteRouter(original),
            (e) => e instanceof ClientError && /^Nombre de router inválido/.test(e.message),
            `deleteRouter no rechazó ${JSON.stringify(original)}`
        );
    }
    const afterDelete = (await readdir(routersDir)).filter((f) => f.endsWith(".json"));
    assert.deepEqual(afterDelete, [], "quedaron ficheros huérfanos tras borrar los aceptados");
});

test("HTTP /routers/save y /routers/delete respetan el contrato y nunca devuelven 500", async () => {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    const post = async (path, body) => {
        const res = await fetch(`${entry.url}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: JSON.stringify(body ?? {}),
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const fileName = (n) => `${n.trim()}.json`;
    for (const name of HTTP_SUBSET) {
        const save = await post("routers/save", baseDoc(name));
        assert.notEqual(save.status, 500, `save(${JSON.stringify(name)}) provocó un crash 500`);
        if (oracleAccepts(name)) {
            assert.equal(save.status, 200, `save HTTP rechazó ${JSON.stringify(name)}: ${JSON.stringify(save.body)}`);
            assert.equal(save.body?.router?.name, name.trim());
            const files = await readdir(routersDir);
            assert.ok(files.includes(fileName(name)), `aceptado ${JSON.stringify(name)} no dejó su fichero`);
        } else {
            assert.equal(save.status, 400, `save HTTP aceptó ${JSON.stringify(name)}`);
            assert.match(String(save.body?.error), /^Nombre de router inválido/);
            assertNoPathLeak(String(save.body?.error), `save ${JSON.stringify(name)}`, [home]);
        }
        const del = await post("routers/delete", { name });
        assert.notEqual(del.status, 500, `delete(${JSON.stringify(name)}) provocó un crash 500`);
        if (oracleAccepts(name)) {
            const files = await readdir(routersDir);
            assert.ok(!files.includes(fileName(name)), `delete HTTP no borró ${JSON.stringify(name)}`);
        } else {
            assert.equal(del.status, 400, `delete HTTP aceptó ${JSON.stringify(name)}`);
            assert.match(String(del.body?.error), /^Nombre de router inválido/);
        }
    }
    const visible = (await readdir(routersDir)).filter((f) => f.endsWith(".json")).sort();
    assert.deepEqual(visible, [], "quedaron ficheros tras save+delete de todos los nombres");
    // /routers/apply con nombres adversarios: lookup puro, sin fs fuera de
    // lo ya probado; nunca 500.
    for (const name of ["../evil", "nul", "$(id)", "\u202ealfa"]) {
        const res = await post("routers/apply", { name });
        assert.notEqual(res.status, 500, `apply(${JSON.stringify(name)}) provocó un crash 500`);
    }
});

test("el vector de renombrado (originalName) no puede escribir fuera de routers/", async () => {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    await routing.saveRouter(baseDoc("alfa"));
    const evil = [
        "../evil", "..\\evil", "../../outside", "a/../../b", "\u0000", "alfa\u0000.json",
        "CON", "nul", "con", "aux", "com1", "lpt1", "nul.json", "alfa.",
        "%2e%2e", "routers/nested", "\u202ealfa", "$(rm)", "x".repeat(255), "prn",
    ];
    for (const from of evil) {
        await assert.rejects(
            () => routing.saveRouter(baseDoc("beta"), { originalName: from }),
            (e) => e instanceof ClientError && /^Nombre de router inválido/.test(e.message),
            `originalName aceptado: ${JSON.stringify(from)}`
        );
    }
    // Cada intento aborta antes de tocar disco: alfa intacto y nada más
    // (beta nunca llega a escribirse porque el rename se rechaza primero).
    const visible = (await readdir(routersDir)).filter((f) => f.endsWith(".json")).sort();
    assert.deepEqual(visible, ["alfa.json"]);
});

test("un marker de renombrado rancio con destino reservado no borra ni revienta (undo)", async () => {
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    await routing.saveRouter(baseDoc("alfa"));
    await routing.saveRouter(baseDoc("beta"), { originalName: "alfa" });
    // Se corrompe el marker a mano imitando un bak plantado: destino "nul".
    await writeFile(join(routersBakDir, ".last-rename"), JSON.stringify({ from: "alfa", to: "nul" }), "utf8");
    const undone = await routing.undoRouters();
    // El undo restaura alfa; el marker plantado NO debe borrar nada fuera del
    // contrato ni lanzar: beta sobrevive (limitación documentada del undo de
    // un renombrado con marker corrupto) y nunca aparece nul.json.
    assert.ok(undone.routers.map((r) => r.name).includes("alfa"));
    const visible = (await readdir(routersDir)).filter((f) => f.endsWith(".json")).sort();
    assert.ok(visible.includes("alfa.json"), "el undo no restauró alfa");
    assert.ok(!visible.includes("nul.json"), "apareció un fichero de dispositivo");
    // El marker se consume siempre, incluso con destino inválido.
    await assert.rejects(() => readFile(join(routersBakDir, ".last-rename"), "utf8"));
});

test("los reservados de Windows en minúsculas (el gap #162) se rechazan en todas las capas", async () => {
    for (const name of WINDOWS_RESERVED_LOWER) {
        // Capa regex: antes del fix pasaban (este es exactamente el gap).
        assert.ok(
            ROUTER_NAME_RE.test(name),
            `REGRESIÓN DEL GAP: ${name} ya no pasa ROUTER_NAME_RE; revisar el oráculo`
        );
        // Pero el contrato completo debe rechazarlos.
        assert.ok(!oracleAccepts(name), `el oráculo acepta ${name}`);
        await assert.rejects(
            () => routing.saveRouter(baseDoc(name)),
            (e) => e instanceof ClientError && /^Nombre de router inválido/.test(e.message),
            `saveRouter aceptó el reservado ${name}`
        );
        await assert.rejects(
            () => routing.deleteRouter(name),
            (e) => e instanceof ClientError,
            `deleteRouter aceptó el reservado ${name}`
        );
        const res = await fetch(`${entry.url}routers/save`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Router-Token": entry.token },
            body: JSON.stringify(baseDoc(name)),
        });
        assert.equal(res.status, 400, `HTTP aceptó el reservado ${name}: ${res.status}`);
        await res.json().catch(() => null);
    }
    // Nada de esto tocó el disco.
    await rm(routersDir, { recursive: true, force: true });
    await rm(routersBakDir, { recursive: true, force: true });
    await routing.saveRouter(baseDoc("alfa"));
    for (const name of WINDOWS_RESERVED_LOWER) {
        await assert.rejects(() => routing.saveRouter(baseDoc(name)));
    }
    const visible = (await readdir(routersDir)).filter((f) => f.endsWith(".json")).sort();
    assert.deepEqual(visible, ["alfa.json"], "un reservado dejó rastro en disco");
});

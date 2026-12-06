// Tests de borde unitarios de isSafeRouterName (issue #402).
//
// router-name-fuzz.test.mjs (#162) ya cubre el corpus adversario a través de
// las cuatro capas del producto (regex → normalizeRouterDoc → disco → HTTP).
// Este suite complementa ese fuzz con dos ángulos distintos:
//
//   1. Unitario puro sobre isSafeRouterName (sin servidor): un corpus de casos
//      de borde explícitos — path traversal, rutas absolutas, barras
//      invertidas, secuencias URL-codificadas, caracteres de control, Unicode
//      (emoji, CJK, acentos, homoglyphs cirílico/griego, BOM, RTL), nombres de
//      dispositivo Windows reservados en minúsculas/mayúsculas/mixto y la cota
//      de longitud 64/65 — más un fuzz determinista (mulberry32, semilla fija)
//      contra un oráculo independiente del código de producto.
//   2. Guard de persistencia: la validación se aplica en TODAS las rutas que
//      crean o guardan routers (saveRouter con nombre propio inválido, renombrado
//      con originalName inválido y deleteRouter con nombre inválido): cada caso
//      lanza ClientError y no escribe nada fuera de ROUTERS_DIR.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-is-safe-name-"));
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
const { isSafeRouterName, ClientError, setDefaultCatalogLoader } = await import("../routing-core.mjs");

const routersDir = routing.ROUTERS_DIR;

// Catálogo determinista inyectado: saveRouter valida los models de las rutas
// contra el catálogo detectado (strictModels), así que sin loader el guard de
// nombre ni siquiera se ejercita. No hay red: detectedCatalog es local.
setDefaultCatalogLoader(async () => ({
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
}));

after(async () => {
    await removeTempDir(home);
});

// ======================= oráculo (independiente del producto) ================

const SHAPE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED = new Set([
    "con",
    "prn",
    "aux",
    "nul",
    ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/**
 * isSafeRouterName NO trimea (quien llama —normalizeRouterDoc, deleteRouter—
 * decide el trim); aquí se compara contra la forma cruda + reservados.
 */
function oracleAccepts(value) {
    if (typeof value !== "string") return false;
    return SHAPE.test(value) && !RESERVED.has(value);
}

// ========================= corpus de borde explícito =========================

const CORPUS = [
    // válidos de control
    ["a", true],
    ["9", true],
    ["z9", true],
    ["mi-router", true],
    ["0-9-a", true],
    ["a--b", true],
    ["com10", true],
    ["com99", true],
    ["lpt10", true],
    ["lpt99", true],
    ["x".repeat(64), true],
    // traversal
    ["..", false],
    ["../x", false],
    ["../evil", false],
    ["../../etc/passwd", false],
    ["a/../../b", false],
    ["./x", false],
    [".hidden", false],
    ["....//", false],
    ["%2e", false],
    ["%2e%2e", false],
    ["%2e%2e%2f", false],
    ["%2E%2E%5C", false],
    ["%252e%252e", false],
    ["..%2f", false],
    ["..%5c", false],
    ["%c0%ae%c0%ae", false],
    ["alfa/../beta", false],
    // rutas absolutas y barras invertidas
    ["/etc/passwd", false],
    ["C:\\evil", false],
    ["c:/windows/system32", false],
    ["\\\\?\\c:\\evil", false],
    ["\\\\localhost\\c$", false],
    ["..\\..\\evil", false],
    ["a\\b", false],
    ["/", false],
    ["\\", false],
    ["\\\\", false],
    // caracteres de control y null bytes
    ["a\u0000b", false],
    ["\u0000", false],
    ["\u0000.json", false],
    ["a\x1bb", false],
    ["a\x7fb", false],
    ["\x0c", false],
    // Unicode: emoji, CJK, acentos, homoglyphs, BOM, RTL, invisibles
    ["路由器", false],
    ["alfa\u{1F600}", false],
    ["\u{1F4A9}", false],
    ["é", false],
    ["r\u00f6uter", false],
    ["аlfa", false], // 'a' cirílica
    ["αlfa", false], // alpha griega
    ["ｃｏｍ１", false], // fullwidth
    ["\u202ealfa", false], // RTL override
    ["\uFEFFalfa", false], // BOM
    ["a\u200Db", false], // word joiner
    ["a\u0300", false], // combining accent suelto
    ["\ud800", false], // lone surrogate
    ["a\uff0fb", false], // fullwidth solidus
    // reservados de Windows en minúsculas, mayúsculas y mixto
    ...["con", "prn", "aux", "nul"].map((n) => [n, false]),
    ...["CON", "PRN", "AUX", "NUL"].map((n) => [n.toLowerCase(), false]),
    ...["Con", "Nul", "Aux", "Prn"].map((n) => [n, false]),
    ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`).map((n) => [n, false]),
    ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`).map((n) => [n, false]),
    ["con.json", false],
    ["nul.json", false],
    ["com1.json", false],
    // forma inválida / longitud fuera de cota
    ["", false],
    [" ", false],
    ["-a", false],
    ["-a-", false],
    ["x".repeat(65), false],
    ["x".repeat(1000), false],
];

test("isSafeRouterName contiene el corpus de borde explícito (#402)", () => {
    for (const [name, expected] of CORPUS) {
        assert.equal(
            isSafeRouterName(name),
            expected,
            `isSafeRouterName(${JSON.stringify(name)}) debería ser ${expected}`
        );
    }
});

test("isSafeRouterName coincide con el oráculo en un fuzz determinista (#402)", () => {
    const ALPHABET = [
        ...CORPUS.map(([n]) => n),
        "x", "-", "0", "a", ".", "/", "\\", "%", "2", "e", "\u202e", "\u0000",
        "é", "路", "\u{1F600}", "Ｃ", "　", " ",
    ];
    let seed = 0x402; // semilla fija: el corpus es reproducible test a test
    const next = () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
        t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = 0; i < 2000; i++) {
        const len = 1 + Math.floor(next() * 8);
        let value = "";
        for (let j = 0; j < len; j++) value += ALPHABET[Math.floor(next() * ALPHABET.length)];
        assert.equal(
            isSafeRouterName(value),
            oracleAccepts(value),
            `divergencia del oráculo en ${JSON.stringify(value)}`
        );
    }
});

// ============ guard de persistencia: todas las rutas de escritura ============

const baseDoc = (name) => ({
    version: 1,
    name,
    displayName: "Guard",
    switching: "manual",
    routes: [{ name: "r", models: ["custom/flash"] }],
});

test("saveRouter rechaza un nombre propio con traversal sin tocar el disco (#402)", async () => {
    await assert.rejects(
        () => routing.saveRouter(baseDoc("../evil"), {}),
        (err) => err instanceof ClientError && /Nombre de router inválido/.test(err.message)
    );
    assert.deepEqual(await readdir(routersDir).catch(() => []), []);
    // nada escapó de ROUTERS_DIR: el home sólo contiene extensions/
    assert.deepEqual(await readdir(home), ["extensions"]);
});

test("saveRouter rechaza un renombrado con originalName inválido (#402)", async () => {
    await routing.saveRouter(baseDoc("alfa"), {});
    const before = (await readdir(routersDir)).slice().sort();
    await assert.rejects(
        () => routing.saveRouter(baseDoc("beta"), { originalName: "..\\x" }),
        (err) => err instanceof ClientError && /Nombre de router inválido/.test(err.message)
    );
    // el renombrado no se materializó: sigue sólo "alfa.json"
    assert.deepEqual((await readdir(routersDir)).slice().sort(), before);
});

test("deleteRouter rechaza nombres inválidos (traversal, reservados, vacío) (#402)", async () => {
    const before = (await readdir(routersDir).catch(() => [])).slice().sort();
    for (const bad of ["../x", "..\\x", "con", "NUL", "", "a/b", "x".repeat(65)]) {
        await assert.rejects(
            () => routing.deleteRouter(bad, {}),
            (err) => err instanceof ClientError && /Nombre de router inválido/.test(err.message),
            `deleteRouter(${JSON.stringify(bad)}) debería rechazar`
        );
    }
    // ningún rechazo modificó el directorio de routers
    assert.deepEqual((await readdir(routersDir).catch(() => [])).slice().sort(), before);
});

test("saveRouter y deleteRouter aceptan los nombres válidos del corpus (#402)", async () => {
    const { router } = await routing.saveRouter(baseDoc("mi-router"), {});
    assert.equal(router.name, "mi-router");
    const files = await readdir(routersDir);
    assert.ok(files.includes("mi-router.json"));
    await routing.deleteRouter("mi-router", {});
    assert.ok(!(await readdir(routersDir)).includes("mi-router.json"));
});

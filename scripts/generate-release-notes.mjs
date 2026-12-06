#!/usr/bin/env node
// Issue #308: auto-genera notas de release a partir de los metadatos de los PRs
// mergeados desde la última etiqueta (tag) y de las issues enlazadas.
//
// Es COMPLEMENTARIO al bot de release existente (release.yml). El bot publica la
// release con `gh release create --generate-notes`; este script produce un
// Markdown alternativo, agrupado por label/categoría, listo para pasarle a
// `gh release create --notes-file <archivo>` cuando se quieran notas curadas en
// lugar de las genéricas de GitHub. No toca ni duplica la lógica del bot.
//
// Uso (CLI):
//   node scripts/generate-release-notes.mjs [--repo owner/name] [--from v1.0.98]
//     [--to v1.0.99] [--output notas.md] [--lang es|en|both]
//
// Determinismo y testabilidad: toda la lógica de parseo y agrupación vive en
// funciones puras exportadas (parseLinkedIssues, resolveCategory, groupChanges,
// renderNotes) que no hacen llamadas a `gh`. El modelo de entrada (PRs e issues
// ya resueltos) se alimenta desde datos de ejemplo en los tests unitarios; la
// capa CLI (`collectChanges`) es la única que invoca gh autenticado. Sin
// credenciales nuevas: reutiliza la sesión `gh` existente.

import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Orden canónico de categorías y a qué label de GitHub pertenecen. Un label no
// reconocido cae en "other" para no perder cambios (acceptance: missing labels).
export const CATEGORY_ORDER = ["feature", "bug", "documentation", "refactoring", "other"];

// Mapeo label (minúsculas) -> categoría. Cubre los labels que usa el repo y
// sinónimos habituales; "enhancement" es el label de feature de GitHub.
const LABEL_TO_CATEGORY = {
    bug: "bug",
    "bug fix": "bug",
    fix: "bug",
    enhancement: "feature",
    feature: "feature",
    "good first issue": "feature",
    documentation: "documentation",
    docs: "documentation",
    refactoring: "refactoring",
    refactor: "refactoring",
    cleanup: "refactoring",
    ci: "other",
};

// Prioridad de clasificación cuando un cambio lleva varias labels: la más
// específica gana (un "bug" etiquetado también como "enhancement" es una
// corrección). Es independiente del orden de exhibición de CATEGORY_ORDER.
const CATEGORY_PRIORITY = ["bug", "feature", "refactoring", "documentation"];

// Títulos de sección por idioma. El repo documenta en ES y EN, así que "both"
// (por defecto) emite ambos bloques como hace CHANGELOG.
const SECTION_TITLES = {
    es: { feature: "Nuevas funcionalidades", bug: "Correcciones", documentation: "Documentación", refactoring: "Refactorizado", other: "Otros cambios" },
    en: { feature: "Features", bug: "Bug fixes", documentation: "Documentation", refactoring: "Refactoring", other: "Other changes" },
};

const RUN_HEADER = {
    es: "Notas de release",
    en: "Release notes",
};

/** Normaliza una colección de labels (objetos {name} o strings) a minúsculas. */
export function normalizeLabels(labels) {
    return (labels ?? [])
        .map((l) => (typeof l === "string" ? l : l?.name))
        .filter((n) => typeof n === "string" && n.length > 0)
        .map((n) => n.toLowerCase());
}

/**
 * Extrae los números de issue enlazados en un body de PR mediante las palabras
 * mágicas de GitHub (closes/fixes/resolves + #N o URL completa). Devuelve
 * números únicos preservando el orden de aparición.
 */
export function parseLinkedIssues(text) {
    const found = [];
    const seen = new Set();
    if (!text) return found;
    // Patrón robusto: palabra mágica + referencia (#N u URL de issue), permitindo
    // texto intermedio ("in v1.2", "the bug in").
    const keywordRe = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[^\n#]*?(?:#(\d+)|\/issues\/(\d+))/gi;
    let m;
    while ((m = keywordRe.exec(String(text))) !== null) {
        const num = Number(m[1] ?? m[2]);
        if (Number.isFinite(num) && !seen.has(num)) {
            seen.add(num);
            found.push(num);
        }
    }
    return found;
}

/**
 * Determina la categoría de un cambio a partir de sus labels (y opcionalmente
 * los labels de las issues enlazadas). Prioridad: bug > feature > documentation
 * > refactoring > other. Un label desconocido no descarta el cambio: si no hay
 * ninguno reconocible se clasifica como "other".
 */
export function resolveCategory(labels, issueLabels = []) {
    const all = [...normalizeLabels(labels), ...normalizeLabels(issueLabels)];
    let matched = null;
    for (const label of all) {
        const cat = LABEL_TO_CATEGORY[label];
        if (!cat || cat === "other") continue;
        const idx = CATEGORY_PRIORITY.indexOf(cat);
        if (matched === null || idx < CATEGORY_PRIORITY.indexOf(matched)) {
            matched = cat;
        }
    }
    return matched ?? "other";
}

/**
 * Agrupa los cambios por categoría. Cada PR es { number, title, url, labels,
 * linkedIssues }. `issueLabels` es un mapa number -> labels[] para las issues
 * enlazadas. Devuelve { [categoria]: entrada[] } donde cada entrada es
 * { prNumber, title, prUrl, issues: [{ number, url }] }, solo con categorías no
 * vacías y en CATEGORY_ORDER al renderizar.
 */
export function groupChanges(prs, issueLabels = {}) {
    const groups = {};
    for (const pr of prs ?? []) {
        const linked = pr.linkedIssues ?? [];
        const linkedLabels = linked.flatMap((n) => issueLabels[n] ?? []);
        const category = resolveCategory(pr.labels, linkedLabels);
        const entry = {
            prNumber: pr.number,
            title: (pr.title ?? "").trim(),
            prUrl: pr.url,
            issues: linked.map((n) => ({
                number: n,
                url: pr.issueUrls?.[n] ?? issueUrlsFromPR(pr, n),
            })),
        };
        (groups[category] ??= []).push(entry);
    }
    return groups;
}

// Fallback: si no se pasó la URL explícita de la issue, la reconstruimos a
// partir de la URL del PR (mismo owner/repo).
function issueUrlsFromPR(pr, num) {
    if (!pr?.url) return undefined;
    const base = String(pr.url).replace(/\/pull\/\d+.*$/, "");
    return `${base}/issues/${num}`;
}

/** Renderiza una línea Markdown segura (escapa corchetes del título). */
function safeTitle(title) {
    return String(title).replace(/\[/g, "(").replace(/\]/g, ")");
}

/**
 * Construye el Markdown de notas. `meta` = { version, compareUrl }. `groups` es
 * la salida de groupChanges. `lang` es "es" | "en" | "both". Sin cambios: nota
 * de que no hay entradas. No se emiten secretos: solo números, títulos y URLs.
 */
export function renderNotes(meta, groups, lang = "both") {
    const langs = lang === "both" ? ["es", "en"] : [lang];
    const anyEntries = CATEGORY_ORDER.some((c) => (groups[c] ?? []).length > 0);
    const lines = [];
    for (const l of langs) {
        lines.push(`## ${RUN_HEADER[l]}${meta.version ? ` — ${meta.version}` : ""}`);
        lines.push("");
        if (!anyEntries) {
            lines.push(l === "es"
                ? "Sin cambios registrados desde la última versión."
                : "No recorded changes since the last release.");
            lines.push("");
            continue;
        }
        for (const cat of CATEGORY_ORDER) {
            const entries = groups[cat] ?? [];
            if (entries.length === 0) continue;
            lines.push(`### ${SECTION_TITLES[l][cat]}`);
            for (const e of entries) {
                const prLink = e.prUrl
                    ? `([#${e.prNumber}](${e.prUrl}))`
                    : `(#${e.prNumber})`;
                const issueRefs = (e.issues ?? [])
                    .map((i) => (i.url ? `[#${i.number}](${i.url})` : `#${i.number}`))
                    .join(", ");
                const suffix = issueRefs ? ` — ${issueRefs}` : "";
                lines.push(`- ${safeTitle(e.title)} ${prLink}${suffix}`);
            }
            lines.push("");
        }
    }
    if (meta.compareUrl) {
        lines.push(`**Full Changelog**: ${meta.compareUrl}`);
        lines.push("");
    }
    return lines.join("\n").replace(/\n+$/, "\n");
}

// ---------------------------------------------------------------------------
// Capa CLI: única parte que invoca `gh`. No se ejercita en los tests unitarios.
// ---------------------------------------------------------------------------

function runGh(args) {
    const res = spawnSync("gh", args, { encoding: "utf8", cwd: REPO_ROOT });
    if (res.status !== 0) {
        throw new Error(`gh ${args.join(" ")} falló: ${(res.stderr || "").trim()}`);
    }
    return res.stdout;
}

/**
 * Factoría de helpers sobre `gh`. `run(args)` ejecuta gh y devuelve su stdout.
 * Se inyecta para poder testear la capa CLI sin un gh real (issue #321).
 *
 * - ghJson: SOLO para comandos que emiten JSON (usan --json y NO pasan -q).
 *   Un flag -q hace que gh imprima texto plano, y JSON.parse de ese texto
 *   lanza SyntaxError: por eso los comandos con -q deben usar ghText.
 * - ghText: para comandos con -q (jq) que devuelven texto plano.
 */
export function createGhHelpers(run = runGh) {
    return {
        ghJson: (args) => JSON.parse(run(args)),
        ghText: (args) => String(run(args)).trim(),
    };
}

// Instancia por defecto sobre el gh real; las funciones CLI la aceptan inyectada.
const DEFAULT_GH = createGhHelpers();

export function currentRepo(gh = DEFAULT_GH) {
    // -q => texto plano: debe ir por ghText, no por ghJson.
    return gh.ghText(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
}

export function latestTag(gh = DEFAULT_GH) {
    // -q => texto plano: debe ir por ghText, no por ghJson.
    return gh.ghText(["release", "list", "--limit", "1", "--json", "tagName", "-q", ".[0].tagName"]) || null;
}

function compareUrl(repo, from, to) {
    if (!from) return `https://github.com/${repo}/releases/tag/${to ?? ""}`;
    return `https://github.com/${repo}/compare/${from}...${to ?? "HEAD"}`;
}

// Ventana (en días) que se usa cuando no se puede resolver el publishedAt del
// tag de la última release. Evita dejar el filtro merged:>= sin acotar (#322).
export const FALLBACK_WINDOW_DAYS = 30;

// gh imprime "release not found" (o un HTTP 404) cuando el tag no tiene release
// asociada. Solo ese caso se tolera como error esperado al resolver la fecha;
// cualquier otro fallo se propaga en lugar de silenciarse bajo un null.
export function isReleaseNotFoundError(err) {
    const msg = String(err?.message ?? err ?? "").toLowerCase();
    return msg.includes("release not found")
        || msg.includes("could not be found")
        || msg.includes("not found")
        || msg.includes("no releases found")
        || /\b404\b/.test(msg);
}

function isoDaysAgo(now, days) {
    return new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Resuelve la fecha inferior (YYYY-MM-DD) para el filtro merged:>= a partir de
 * `from`, que puede ser una fecha explícita o un tag de release. `lookup(tag)`
 * devuelve el publishedAt del tag (texto plano) o lanza si gh falla.
 *
 * Comportamiento (#322):
 *  - sin `from`              => null (no hay release previa; es válido, no se avisa).
 *  - fecha explícita         => esa fecha (YYYY-MM-DD).
 *  - tag con release         => fecha de publicación del tag.
 *  - tag sin release / vacío => ventana FALLBACK_WINDOW_DAYS días + console.warn.
 *  - error inesperado        => se propaga (no se oculta bajo un null over-inclusivo).
 *
 * El fallback NUNCA es null cuando `from` es un tag: un null dejaría el buscador
 * sin acotar y listaría TODOS los PRs mergeados (over-inclusive). Se inyecta
 * `now` para que el fallback sea determinista y testeable.
 */
export function resolveSinceDate(from, lookup, now = new Date()) {
    if (!from) return null;
    if (/^\d{4}-\d{2}-\d{2}/.test(from)) return from.slice(0, 10);

    let published = "";
    try {
        published = String(lookup(from) ?? "").trim();
    } catch (err) {
        if (!isReleaseNotFoundError(err)) throw err;
        console.warn(`Warning: publishedAt lookup failed, using ${FALLBACK_WINDOW_DAYS}-day fallback`);
        return isoDaysAgo(now, FALLBACK_WINDOW_DAYS);
    }
    if (!published) {
        console.warn(`Warning: publishedAt lookup failed, using ${FALLBACK_WINDOW_DAYS}-day fallback`);
        return isoDaysAgo(now, FALLBACK_WINDOW_DAYS);
    }
    return published.slice(0, 10);
}

// ---------------------------------------------------------------------------
// Issue #442: extracción de PRs desde commits squash-merge (rango compare).
// ---------------------------------------------------------------------------

// Patrón para extraer el número de PR de un mensaje de squash-merge.
// GitHub genera mensajes como "título (#NNN)" o "título (#NNN) (#MMM)".
// Nos quedamos con TODOS los números entre paréntesis al final del mensaje,
// ya que el squash-merge de un PR incluye tanto el # del PR original como el
// # del PR de squash si hubo rebase. El último es el PR real en main.
const SQUASH_PR_RE = /\(#(\d+)\)\s*$/;

/**
 * Extrae números de PR desde una lista de mensajes de commit (squash-merge).
 * Función pura: recibe strings, devuelve números únicos sin duplicados.
 * Omite commits que no terminan en (#N) (chore, docs, etc.).
 *
 * @param {string[]} commitMessages - Lista de mensajes de commit (solo primera línea).
 * @returns {number[]} Números de PR en orden de aparición, sin duplicados.
 */
export function extractPrsFromCommits(commitMessages) {
    const nums = [];
    const seen = new Set();
    for (const msg of commitMessages ?? []) {
        // Solo considerar la primera línea del mensaje.
        const firstLine = String(msg).split("\n")[0];
        const m = firstLine.match(SQUASH_PR_RE);
        if (m) {
            const num = Number(m[1]);
            if (!seen.has(num)) {
                seen.add(num);
                nums.push(num);
            }
        }
    }
    return nums;
}

/**
 * Reúne los cambios usando el endpoint compare de GitHub API entre dos tags.
 * Extrae PRs squash-mergeados desde los mensajes de commit y enriquece cada
 * uno con título, URL, labels y linkedIssues. Devuelve { prs, issueLabels }.
 *
 * A diferencia de collectChanges (que usa búsqueda por fecha), este método usa
 * el rango exacto de commits entre dos tags, evitando depender de la fecha de
 * publicación del tag o ventanas de fallback.
 */
export function collectFromCompare(repo, from, to, gh = DEFAULT_GH) {
    const comparePath = `repos/${repo}/compare/${from}...${to}`;
    const data = gh.ghJson(["api", comparePath]);
    const commits = (data.commits ?? []).map((c) => c.commit?.message ?? "");
    const prNumbers = extractPrsFromCommits(commits);

    const prs = [];
    const linkedAll = new Set();
    for (const num of prNumbers) {
        try {
            const pr = gh.ghJson(["pr", "view", String(num), "--repo", repo, "--json", "number,title,url,labels,body"]);
            const linked = parseLinkedIssues(pr.body);
            linked.forEach((n) => linkedAll.add(n));
            prs.push({
                number: pr.number,
                title: pr.title,
                url: pr.url,
                labels: (pr.labels ?? []).map((l) => l.name),
                linkedIssues: linked,
            });
        } catch {
            // PR no accesible (cerrado sin merge, eliminado, etc.) — se omite.
        }
    }

    const issueLabels = {};
    for (const num of linkedAll) {
        try {
            const iss = gh.ghJson(["issue", "view", String(num), "--repo", repo, "--json", "labels,number,url"]);
            issueLabels[num] = (iss.labels ?? []).map((l) => l.name);
        } catch {
            issueLabels[num] = [];
        }
    }
    return { prs, issueLabels };
}

/**
 * Reúne los cambios usando gh autenticado: PRs mergeados desde la última etiqueta
 * y los labels de sus issues enlazadas. Devuelve { prs, issueLabels }.
 */
export function collectChanges(repo, from, gh = DEFAULT_GH) {
    // El buscador de GitHub filtra por FECHA, no por nombre de etiqueta: si nos
    // dan un tag, resolvemos su fecha de publicación (gh release view) para el
    // filtro merged:>=. Si el tag no tiene release, caemos a una ventana de
    // FALLBACK_WINDOW_DAYS días (nunca null) para no dejar el filtro over-inclusivo.
    // -q emite texto plano, así que el lookup va por gh.ghText (no ghJson, que
    // haría JSON.parse). Se usa el helper inyectado `gh` para conservar la
    // inyección de la capa CLI (issue #321).
    const sinceDate = resolveSinceDate(
        from,
        (tag) => gh.ghText(["release", "view", tag, "--repo", repo, "--json", "publishedAt", "-q", ".publishedAt"]),
    );
    const search = `is:merged${sinceDate ? ` merged:>=${sinceDate}` : ""}`;
    const prs = gh.ghJson([
        "pr", "list", "--repo", repo, "--state", "merged",
        "--search", search,
        "--limit", "200",
        "--json", "number,title,url,labels,body,mergedAt",
    ]);
    const linkedAll = new Set();
    const enriched = prs.map((pr) => {
        const linked = parseLinkedIssues(pr.body);
        linked.forEach((n) => linkedAll.add(n));
        return {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            labels: (pr.labels ?? []).map((l) => l.name),
            linkedIssues: linked,
        };
    });
    const issueLabels = {};
    for (const num of linkedAll) {
        try {
            const iss = gh.ghJson(["issue", "view", String(num), "--repo", repo, "--json", "labels,number,url"]);
            issueLabels[num] = (iss.labels ?? []).map((l) => l.name);
        } catch {
            issueLabels[num] = [];
        }
    }
    return { prs: enriched, issueLabels };
}

function parseArgs(argv) {
    const opts = { lang: "both" };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === "--repo") opts.repo = argv[++i];
        else if (a === "--from") opts.from = argv[++i];
        else if (a === "--to") opts.to = argv[++i];
        else if (a === "--output") opts.output = argv[++i];
        else if (a === "--lang") opts.lang = argv[++i];
        else if (a === "--help" || a === "-h") opts.help = true;
    }
    return opts;
}

const HELP = `Uso: node scripts/generate-release-notes.mjs [opciones]

Opciones:
  --repo owner/name   Repositorio objetivo (por defecto: el actual vía gh).
  --from <tag>        Etiqueta de partida (por defecto: la última release).
  --to <tag>          Etiqueta de destino para el enlace Full Changelog.
  --output <archivo>  Escribe el Markdown a un archivo (por defecto: stdout).
  --lang es|en|both   Idioma de las notas (por defecto: both).
  -h, --help          Muestra esta ayuda.

Genera notas agrupadas por label, listas para gh release create --notes-file.`;

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        process.stdout.write(`${HELP}\n`);
        return 0;
    }
    const repo = opts.repo ?? currentRepo();
    const from = opts.from ?? latestTag();
    // Issue #442: cuando se proporcionan ambos tags (--from y --to), usar el
    // rango compare en lugar de la búsqueda por fecha. Esto evita depender de
    // la fecha de publicación del tag y garantiza que se capturen todos los
    // PRs squash-mergeados entre las dos etiquetas.
    const { prs, issueLabels } = (from && opts.to)
        ? collectFromCompare(repo, from, opts.to)
        : collectChanges(repo, from);
    const groups = groupChanges(prs, issueLabels);
    const meta = {
        version: opts.to ?? null,
        compareUrl: compareUrl(repo, from, opts.to),
    };
    const notes = renderNotes(meta, groups, opts.lang);
    if (opts.output) {
        writeFileSync(resolve(REPO_ROOT, opts.output), notes, "utf8");
        process.stderr.write(`Notas escritas en ${opts.output}\n`);
    } else {
        process.stdout.write(notes);
    }
    return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    try {
        process.exitCode = main();
    } catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        process.exitCode = 1;
    }
}

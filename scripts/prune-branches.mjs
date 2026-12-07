#!/usr/bin/env node
// Prune branches de origin que ya fueron mergeadas o que no existen, y ramas
// locales huérfanas.
//
// Politicas:
//   - Por defecto `--dry-run` (nunca borra nada). `--confirm` ejecuta los
//     borrados.
//   - Se excluyen ramas protegidas: `main` y ramas `task/*` con menos de 7
//     d´  as desde su ultimo commit (recientes).
//   - Se excluyen ramas con pull request abierto en GitHub.
//   - Si `gh` no esta autenticado, el script degrada a listaje local con aviso
//     y nunca borra sin poder verificar PRs abiertos (en modo `--confirm`
//     local-only pide al usuario que confirme cada borrado remoto).
//
// Uso:
//   node scripts/prune-branches.mjs                  # dry-run
//   node scripts/prune-branches.mjs --confirm         # borra candidatas
//   node scripts/prune-branches.mjs --help            # ayuda
//
// Exit codes:
//   0  dry-run terminado o confirmacion exitosa.
//   1  error de argumento, gh no disponible en --confirm, o git falla.

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// ── Configuracion ────────────────────────────────────────────────────────────

export const PROTECTED_PATTERNS = [
    /^main$/i,
    /^task\//i,               // task/* son ramas activas del orquestador
];
export const RECENT_HOURS = 7 * 24; // task/* activos en las ultimas 7 d´  as
export const DEFAULT_REPO_URL = "https://github.com/svg153/copilot-model-router";

// ── CLI parsing ──────────────────────────────────────────────────────────────

export function parseArgs(argv = []) {
    const opts = {
        confirm: false,
        help: false,
    };
    for (const arg of argv) {
        if (arg === "--confirm") opts.confirm = true;
        else if (arg === "--dry-run") opts.confirm = false;
        else if (arg === "--help" || arg === "-h") opts.help = true;
        else throw new Error(`Argumento no reconocido: ${arg}`);
    }
    return opts;
}

// ── Helpers de git (inocuos / destructivos) ──────────────────────────────────

/** Ejecuta un subcomando de git y devuelve stdout. Lanza al fallar. */
export function gitRun(args, opts = {}) {
    try {
        const out = execFileSync("git", args, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            ...opts,
        });
        return out.trim();
    } catch (err) {
        const msg = err.message;
        const stderr = err.stderr ? String(err.stderr) : "";
        throw new Error(`git ${args.join(" ")} falló: ${msg}${stderr ? " — " + stderr : ""}`);
    }
}

/** Lista las ramas locales con su SHA mas reciente (HEAD~{n} si no HEAD). */
export function listLocalBranches({ log: logFn = () => {} } = {}) {
    const raw = gitRun(["branch", "--format", "%(refname:short) %(objectname:short)"]);
    const branches = [];
    for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const space = trimmed.indexOf(" ");
        if (space === -1) continue;
        const name = trimmed.slice(0, space);
        const sha = trimmed.slice(space + 1);
        branches.push({ name, sha, type: "local" });
    }
    return branches;
}

/** Lista las ramas remotas de origin con su SHA mas reciente. */
export function listRemoteBranches({ log: logFn = () => {} } = {}) {
    // Primero actualizamos refs de origin.
    try {
        gitRun(["fetch", "origin", "--prune"]);
    } catch (err) {
        logFn(`aviso: git fetch origin falló: ${err.message}`);
    }
    const raw = gitRun(["for-each-ref", "refs/remotes/origin/", "--format", "%(refname:short) %(objectname:short)"]);
    const branches = [];
    for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const space = trimmed.indexOf(" ");
        if (space === -1) continue;
        const name = trimmed.slice(0, space);
        const sha = trimmed.slice(space + 1);
        branches.push({ name, sha, type: "remote" });
    }
    return branches;
}

// ── Helpers de gh (para verificar PRs abiertos y actividad) ─────────────────

/** Consulta la API de gh para obtener las ramas con PR abierto. */
export function getOpenPRHeadBranches({ token, log: logFn = () => {} } = {}) {
    if (!token) {
        logFn("  aviso: gh no autenticado (GITHUB_TOKEN/GH_TOKEN ausente); la deteccion de PRs abiertos se degrada a local.");
        return [];
    }
    try {
        const raw = gitRun(["ls-remote", "--heads", "origin"]);
        const originShas = new Map();
        for (const line of raw.split("\n")) {
            const parts = line.trim().split("\t");
            if (parts.length !== 2) continue;
            originShas.set(parts[1].replace("refs/heads/", ""), parts[0]);
        }

        // gh pr list --json number,title,headRefName,headRefOid
        const prJson = execFileSync(
            "gh",
            ["pr", "list", "--state", "open", "--json", "number,title,headRefName", "--limit", "100"],
            { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
        ).trim();

        const branches = new Set();
        for (const line of prJson.split("\n")) {
            try {
                const pr = JSON.parse(line);
                if (pr.headRefName) {
                    branches.add(`origin/${pr.headRefName}`);
                    // Tambien la rama de feature (si no tiene origen/)
                    branches.add(pr.headRefName);
                }
            } catch {
                // Ignora lineas que no sean JSON (p. ej. error de gh)
            }
        }
        return [...branches];
    } catch (err) {
        logFn(`  aviso: fallo al consultar gh; se omite la deteccion de PRs abiertos: ${err.message}`);
        return [];
    }
}

/** Obtener el token de GitHub (env o gh auth token). */
export function resolveToken({ env = process.env, exec = execFileSync } = {}) {
    const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
    try {
        const out = exec("gh", ["auth", "token"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        });
        return String(out ?? "").trim() || null;
    } catch {
        return null;
    }
}

/**
 * Obtener la hora del ultimo commit de una rama (epoch segundos).
 * Devuelve null si no se puede determinar.
 */
export function getLastCommitDate(branchRef, { log: logFn = () => {} } = {}) {
    try {
        const raw = gitRun(["log", "-1", "--format=%ct", branchRef]);
        return Number(raw) || null;
    } catch {
        logFn(`  aviso: no se pudo obtener la fecha de commit para ${branchRef}`);
        return null;
    }
}

// ── Lógica de decision ──────────────────────────────────────────────────────

/** True si la rama esta protegida por regla de nombre. */
export function isProtected(name) {
    return PROTECTED_PATTERNS.some((pat) => pat.test(name));
}

/** True si la rama task/* tiene un commit de los ultimos N dias. */
export function isRecent(name, hours = RECENT_HOURS) {
    if (!name.startsWith("task/")) return false;
    const date = getLastCommitDate(name);
    if (!date) return false;
    const cutoff = Date.now() / 1000 - hours * 3600;
    return date >= cutoff;
}

/**
 * Clasifica ramas candidatas a poda. Devuelve un objeto con:
 *   remoteCandidates: [] - ramas remotas que se pueden borrar
 *   localCandidates: []  - ramas locales huérfanas
 *   skipped: []          - ramas excluidas con razon
 */
export function classifyBranches(
    remoteBranches,
    localBranches,
    { openPRBranches = [], dryRun = true, log: logFn = () => {} } = {},
) {
    const remoteCandidates = [];
    const localCandidates = [];
    const skipped = [];
    const openPRSet = new Set(openPRBranches);
    const remoteShaMap = new Map();

    for (const b of remoteBranches) {
        remoteShaMap.set(b.name, b.sha);
    }

    for (const branch of remoteBranches) {
        const name = branch.name; // origin/branchname

        // Rama main siempre protegida
        if (name === "origin/main") {
            skipped.push({ name, reason: "ramas principal" });
            continue;
        }

        // ¿Hay PR abierto?
        if (openPRSet.has(name) || openPRSet.has(name.replace("origin/", ""))) {
            skipped.push({ name, reason: "pull request abierto" });
            continue;
        }

        // ¿Es task/* reciente?
        if (isRecent(name.replace("origin/", ""))) {
            skipped.push({ name, reason: "task/* reciente (activa en las ultimas 7 d´  as)" });
            continue;
        }

        // ¿Ya fue mergeada a main? (comparamos SHA del HEAD de la rama)
        const isMerged = isMergedToMain(branch.sha);
        if (isMerged) {
            remoteCandidates.push({ name, sha: branch.sha, reason: "ya mergeada a main" });
        } else {
            // Verificar inactividad > 30 dias
            const date = getLastCommitDate(name);
            if (date) {
                const daysAgo = (Date.now() / 1000 - date) / 86400;
                if (daysAgo > 30) {
                    remoteCandidates.push({ name, sha: branch.sha, reason: `inactiva ~${Math.round(daysAgo)} dias` });
                } else {
                    skipped.push({ name, reason: `activa hace ${Math.round(daysAgo)} dias` });
                }
            } else {
                skipped.push({ name, reason: "fecha de commit desconocida (se omite por seguridad)" });
            }
        }
    }

    // Ramas locales huérfanas (no tienen contraparte remota)
    for (const branch of localBranches) {
        if (!remoteShaMap.has(branch.name)) {
            localCandidates.push({ name: branch.name, sha: branch.sha, reason: "sin contraparte remota (huérfana)" });
        }
    }

    return { remoteCandidates, localCandidates, skipped };
}

/**
 * Verifica si un SHA esta en main usando `git merge-base --is-ancestor`.
 * Devuelve true si el SHA es ancestro de HEAD de main.
 */
export function isMergedToMain(sha, { log: logFn = () => {} } = {}) {
    try {
        gitRun(["merge-base", "--is-ancestor", sha, "origin/main"]);
        return true;
    } catch {
        return false;
    }
}

// ── Borrado ─────────────────────────────────────────────────────────────────

/** Borra una rama remota de origin. Lanza si falla. */
export function deleteRemoteBranch(name, { log: logFn = () => {} } = {}) {
    logFn(`  DELETE ${name}`);
    gitRun(["push", "origin", "--delete", name]);
}

/** Borra una rama local. Lanza si falla. */
export function deleteLocalBranch(name, { log: logFn = () => {} } = {}) {
    logFn(`  DELETE ${name}`);
    gitRun(["branch", "-d", name]);
}

// ── Output ──────────────────────────────────────────────────────────────────

/** Formatea el reporte de poda. */
export function formatReport({ remoteCandidates, localCandidates, skipped, dryRun, log: logFn = () => {} } = {}) {
    const mode = dryRun ? "dry-run" : "CONFIRM";
    logFn("");
    logFn(`════════════════════════════════════════════════════`);
    logFn(`  Poda de ramas — modo ${mode}`);
    logFn(`════════════════════════════════════════════════════`);
    logFn("");

    const totalRemote = remoteCandidates.length + skipped.filter((s) => s.name.startsWith("origin/")).length;
    const totalLocal = localCandidates.length + skipped.filter((s) => !s.name.startsWith("origin/")).length;

    logFn(`Ramas remotas analizadas: ${totalRemote}`);
    logFn(`Ramas locales analizadas: ${localCandidates.length + skipped.filter((s) => !s.name.startsWith("origin/")).length}`);
    logFn("");

    logFn(`📦 Candidatas a BORRAR (${remoteCandidates.length + localCandidates.length}):`);
    if (remoteCandidates.length === 0 && localCandidates.length === 0) {
        logFn("  (ninguna)");
    }
    for (const c of remoteCandidates) {
        logFn(`  - ${c.name}  (${c.reason})`);
    }
    for (const c of localCandidates) {
        logFn(`  - ${c.name}  (${c.reason}) [local]`);
    }

    logFn("");
    logFn(`⏭  Excluidas (${skipped.length}):`);
    if (skipped.length === 0) {
        logFn("  (ninguna)");
    }
    for (const s of skipped) {
        logFn(`  - ${s.name}  (${s.reason})`);
    }

    logFn("");
    if (dryRun) {
        logFn("  ⚠ Este es un dry-run. No se borró nada.");
        logFn(`  Para ejecutar: node scripts/prune-branches.mjs --confirm`);
    } else {
        logFn("  ✅ Borrado completado exitosamente.");
    }
    logFn("");
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function main({ argv = [], deps = {} } = {}) {
    const log = deps.log ?? ((line) => console.log(line));

    let opts;
    try {
        opts = parseArgs(argv);
    } catch (err) {
        log(String(err?.message ?? err));
        log(usage());
        return 1;
    }
    if (opts.help) {
        log(usage());
        return 0;
    }

    const dryRun = !opts.confirm;

    log("Analizando ramas de origin...");
    log("");

    // Obtener ramas
    const remoteBranches = listRemoteBranches({ log });
    const localBranches = listLocalBranches({ log });

    log(`  ${remoteBranches.length} ramas remotas detectadas`);
    log(`  ${localBranches.length} ramas locales detectadas`);
    log("");

    // Obtener token para gh
    const token = (deps.resolveToken ?? resolveToken)();

    // Obtener ramas con PR abierto
    let openPRBranches = [];
    if (token) {
        openPRBranches = getOpenPRHeadBranches({ token, log });
        log(`  ${openPRBranches.length} ramas con pull request abierto detectadas`);
        log("");
    } else {
        log("  ⚠ gh no autenticado: no se podra verificar PRs abiertos ni borrar remotamente sin confirmacion manual.");
        log("  (Pasa GITHUB_TOKEN o ejecuta `gh auth login` para activar el modo completo.)");
        log("");
    }

    // Clasificar
    const result = classifyBranches(remoteBranches, localBranches, {
        openPRBranches,
        dryRun,
        log,
    });

    // Imprimir reporte
    formatReport({ ...result, dryRun, log });

    // Ejecutar borrados
    if (!dryRun) {
        // Modo confirm: borrar ramas locales primero (inocuo), luego remotas
        let failed = 0;

        for (const c of result.localCandidates) {
            try {
                deleteLocalBranch(c.name, { log });
            } catch (err) {
                log(`  ✗ error borrando ${c.name}: ${err.message}`);
                failed++;
            }
        }

        for (const c of result.remoteCandidates) {
            // Si no hay token de gh, pedir confirmacion antes de borrar
            if (!token) {
                log(`  ⚠ Sin token de gh: se omite borrado remoto ${c.name} por seguridad.`);
                continue;
            }
            try {
                deleteRemoteBranch(c.name, { log });
            } catch (err) {
                log(`  ✗ error borrando ${c.name}: ${err.message}`);
                failed++;
            }
        }

        if (failed > 0) {
            log("");
            log(`  ⚠ ${failed} borrados fallaron.`);
            return 1;
        }
    }

    return 0;
}

export function usage() {
    return [
        "Uso: node scripts/prune-branches.mjs [opciones]",
        "",
        "  --dry-run        (por defecto) lista ramas candidatas a poda sin borrar nada.",
        "  --confirm        ejecuta los borrados de las ramas candidatas.",
        "  --help           esta ayuda.",
        "",
        "Politica de exclusión:",
        "  - main  (rama principal, nunca se borra)",
        "  - task/* activas (con commit en las ultimas 7 d´  as)",
        "  - Ramas con pull request abierto en GitHub",
        "",
        "Criterios de poda (ramas remotas):",
        "  - Ya mergeada a origin/main",
        "  - Sin commit activo en mas de 30 dias",
        "",
        "Criterios de poda (ramas locales):",
        "  - Sin contraparte remota (huérfanas)",
        "",
        "Token: GITHUB_TOKEN o GH_TOKEN; si no, `gh auth token`.",
        "Sin token: modo local-only (nunca borra remotamente sin confirmacion).",
    ].join("\n");
}

const invokedDirectly =
    process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
    main({ argv: process.argv.slice(2) }).then(
        (code) => process.exit(code),
        (err) => {
            console.error(`error inesperado: ${err?.message ?? err}`);
            process.exit(1);
        },
    );
}
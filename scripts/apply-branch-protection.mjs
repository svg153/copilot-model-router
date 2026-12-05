#!/usr/bin/env node
// Apply and verify branch protection for `main` (issue #230).
//
// docs/branch-protection.md documented the recommended protection for this
// repository, but `gh api repos/svg153/copilot-model-router/branches/main/protection`
// answered 404: the rule was never applied. Documentation without enforcement is
// a false sense of security, so this script turns the doc into an executable
// gate:
//
//   node scripts/apply-branch-protection.mjs              # dry-run (default)
//   node scripts/apply-branch-protection.mjs --apply      # PUT + verify
//
// The status-check contexts are enumerated from the real check-runs of a recent
// pull request (`GET /commits/{sha}/check-runs`), because GitHub matches
// required contexts by exact check-run name: the `test` job of
// .github/workflows/test.yml runs a matrix, so its check runs are named
// `test (ubuntu-latest, 20)`, not `test`. `--contexts` overrides the discovery.
//
// `required_pull_request_reviews` is intentionally disabled: the Software Factory
// orchestrator squash-merges through the API, so requiring approving reviews
// would deadlock every merge (deviation from the manual recipe in the doc,
// recorded there and in issue #230). CODEOWNERS still routes reviewers; the hard
// gate this script installs is the status-check + no-force-push + no-deletion
// combination with `enforce_admins: true`, so an admin token cannot bypass it.
//
// Zero dependencies: only the global `fetch` for HTTP and `gh auth token` as a
// fallback when no token is in the environment. The token is never printed.
//
// Usage:
//   node scripts/apply-branch-protection.mjs [--dry-run|--apply]
//     [--contexts <name> | --contexts '["a","b"]']... [--owner <owner>]
//     [--repo <name>] [--branch <name>] [--help]
//
// Exit codes:
//   0  dry-run finished (the gap is reported, it does not fail the run) or
//      --apply finished and the post-apply GET matches the payload.
//   1  --apply failed (no contexts to enumerate, PUT rejected, or the
//      verification GET does not match), or GitHub could not be reached.

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const DEFAULT_OWNER = "svg153";
export const DEFAULT_REPO = "copilot-model-router";
export const DEFAULT_BRANCH = "main";
export const DEFAULT_API = "https://api.github.com";
export const API_VERSION = "2022-11-28";

// Jobs of .github/workflows/test.yml that must gate every merge to main.
// A check-run belongs to one of them when its name is exactly the job name or
// the parameterised form GitHub produces for matrix legs.
export const RECOMMENDED_JOBS = ["lint", "test", "release-integrity"];

export function usage() {
    return [
        "Uso: node scripts/apply-branch-protection.mjs [opciones]",
        "",
        "  --dry-run        (por defecto) muestra el gap actual; nunca escribe.",
        "  --apply          envia PUT /repos/{owner}/{repo}/branches/{branch}/protection",
        "                   y verifica con un GET despues.",
        "  --contexts a     fuerza los required_status_checks.contexts (por defecto se",
        "                   enumeran de los check-runs reales de un PR reciente).",
        "                   Repetible; los nombres con comas (legs de matriz) van como",
        "                   un solo valor o como array JSON: '[\"lint\",\"test (x, 20)\"]'.",
        "  --owner/--repo/--branch  objetivo (por defecto svg153/copilot-model-router/main).",
        "  --help           esta ayuda.",
        "",
        "Token: GITHUB_TOKEN o GH_TOKEN; si no, `gh auth token`.",
    ].join("\n");
}

/**
 * One `--contexts` value -> list of context names. Matrix legs such as
 * `test (ubuntu-latest, 22)` contain commas, so the value is NOT split on
 * commas: pass the flag once per context, or a JSON array in a single value.
 */
export function parseContextList(raw) {
    const value = String(raw ?? "").trim();
    if (!value) return [];
    if (value.startsWith("[")) {
        let parsed;
        try {
            parsed = JSON.parse(value);
        } catch (err) {
            throw new Error(`--contexts no es un JSON array valido: ${err.message}`);
        }
        if (!Array.isArray(parsed) || parsed.some((c) => typeof c !== "string")) {
            throw new Error('--contexts debe ser un array de strings, p.ej. ["lint"]');
        }
        return parsed.map((c) => c.trim()).filter(Boolean);
    }
    return [value];
}

/** Parse CLI arguments. Unknown flags throw so main() can fail loudly. */
export function parseArgs(argv = []) {
    const opts = {
        apply: false,
        contexts: null,
        owner: DEFAULT_OWNER,
        repo: DEFAULT_REPO,
        branch: DEFAULT_BRANCH,
        help: false,
    };
    const take = (i, flag) => {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) {
            throw new Error(`Falta el valor de ${flag}`);
        }
        return value;
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const eq = arg.startsWith("--") && arg.includes("=") ? arg.indexOf("=") : -1;
        const flag = eq === -1 ? arg : arg.slice(0, eq);
        const inline = eq === -1 ? null : arg.slice(eq + 1);
        if (flag === "--apply") opts.apply = true;
        else if (flag === "--dry-run") opts.apply = false;
        else if (flag === "--help" || flag === "-h") opts.help = true;
        else if (flag === "--contexts") {
            const raw = inline ?? take(i, flag);
            if (inline === null) i++;
            opts.contexts = [...(opts.contexts ?? []), ...parseContextList(raw)];
        } else if (flag === "--owner") {
            opts.owner = inline ?? take(i, flag);
            if (inline === null) i++;
        } else if (flag === "--repo") {
            opts.repo = inline ?? take(i, flag);
            if (inline === null) i++;
        } else if (flag === "--branch") {
            opts.branch = inline ?? take(i, flag);
            if (inline === null) i++;
        } else {
            throw new Error(`Argumento no reconocido: ${arg}`);
        }
    }
    return opts;
}

export function protectionPath(opts) {
    return `/repos/${opts.owner}/${opts.repo}/branches/${opts.branch}/protection`;
}

/**
 * Exact PUT body for the recommended protection (issue #230 spec).
 * Contexts are sorted so the payload is deterministic and comparable.
 */
export function buildProtectionPayload(contexts = []) {
    return {
        required_status_checks: {
            // Require branches to be up to date before merging.
            strict: true,
            contexts: [...contexts].sort(),
        },
        // Deshabilitado a proposito: el orquestador hace squash-merge via API.
        required_pull_request_reviews: null,
        restrictions: null,
        enforce_admins: true,
        allow_force_pushes: false,
        allow_deletions: false,
    };
}

/** True when a check-run name belongs to one of the gating CI jobs. */
export function isCiJobCheck(name) {
    const value = String(name ?? "");
    return RECOMMENDED_JOBS.some((job) => value === job || value.startsWith(`${job} (`));
}

function enabledFlag(value) {
    return Boolean(value && value.enabled === true);
}

/**
 * GitHub answers a boolean in the PUT body but an `{enabled: boolean}` object in
 * the GET body, and it may report required contexts through `contexts`,
 * `required_status_checks.checks` or the top-level `required_checks`. This
 * normalises every shape into the PUT shape so apply/diff/verify share one
 * comparison.
 */
export function normalizeProtection(body) {
    if (!body || typeof body !== "object") return null;
    const ssc = body.required_status_checks ?? {};
    const contexts = new Set(ssc.contexts ?? []);
    for (const check of ssc.checks ?? []) {
        if (check && check.context) contexts.add(check.context);
    }
    for (const check of body.required_checks ?? []) {
        if (check && check.context) contexts.add(check.context);
    }
    const restrictions = body.restrictions;
    const hasRestrictions =
        Boolean(restrictions) &&
        (Array.isArray(restrictions)
            ? restrictions.length > 0
            : Object.values(restrictions).some((list) => Array.isArray(list) && list.length > 0));
    return {
        required_status_checks: {
            strict: Boolean(ssc.strict),
            contexts: [...contexts].sort(),
        },
        required_pull_request_reviews: body.required_pull_request_reviews
            ? body.required_pull_request_reviews
            : null,
        restrictions: hasRestrictions ? restrictions : null,
        enforce_admins: enabledFlag(body.enforce_admins) || body.enforce_admins === true,
        allow_force_pushes: enabledFlag(body.allow_force_pushes) || body.allow_force_pushes === true,
        allow_deletions: enabledFlag(body.allow_deletions) || body.allow_deletions === true,
    };
}

/** Human-readable list of differences between the live rule and the recommendation. */
export function diffProtection(current, desired) {
    if (!current) {
        return [
            "no existe proteccion de rama (GET devolvio 404): la proteccion recomendada no esta aplicada",
        ];
    }
    const cur = normalizeProtection(current);
    const gaps = [];
    const wanted = desired.required_status_checks.contexts;
    const have = cur.required_status_checks.contexts;
    const missing = wanted.filter((c) => !have.includes(c));
    const extra = have.filter((c) => !wanted.includes(c));
    if (missing.length) gaps.push(`faltan status checks requeridos: ${missing.join(", ")}`);
    if (extra.length) gaps.push(`status checks requeridos de mas: ${extra.join(", ")}`);
    if (!missing.length && !extra.length && !cur.required_status_checks.strict) {
        gaps.push("required_status_checks.strict (branches up to date) no esta activo");
    }
    if (cur.required_pull_request_reviews) {
        gaps.push("required_pull_request_reviews esta activo (debe estar deshabilitado: el orquestador hace squash-merge)");
    }
    if (!cur.enforce_admins) gaps.push("enforce_admins no esta activo");
    if (cur.allow_force_pushes) gaps.push("allow_force_pushes esta permitido");
    if (cur.allow_deletions) gaps.push("allow_deletions esta permitido");
    if (cur.restrictions) gaps.push("hay restrictions de push activas");
    return gaps;
}

/** Minimal GitHub HTTP layer. `request` never throws on 4xx/5xx. */
export function createHttp({ token, fetchImpl = globalThis.fetch, baseUrl = DEFAULT_API } = {}) {
    if (typeof fetchImpl !== "function") {
        throw new Error("fetch no esta disponible: ejecuta con Node >= 20");
    }
    return {
        async request(method, path, body) {
            const headers = {
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": API_VERSION,
            };
            if (token) headers.Authorization = `Bearer ${token}`;
            if (body !== undefined) headers["Content-Type"] = "application/json";
            const res = await fetchImpl(baseUrl + path, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            const text = await res.text();
            let parsed = null;
            if (text) {
                try {
                    parsed = JSON.parse(text);
                } catch {
                    parsed = { message: text };
                }
            }
            return { status: res.status, body: parsed };
        },
    };
}

/**
 * Token from the environment (GITHUB_TOKEN/GH_TOKEN) or from the `gh` CLI.
 * Returns null when neither is available; the value is never logged.
 */
export function resolveToken({ env = process.env, exec = execFileSync } = {}) {
    const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
    if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
    try {
        const out = exec("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        const value = String(out ?? "").trim();
        return value || null;
    } catch {
        return null;
    }
}

/**
 * Enumerate the exact check-run names of the gating CI jobs, taken from the head
 * commit of the most recently updated pull requests that actually ran CI.
 */
export async function discoverContexts(http, opts, { limit = 10 } = {}) {
    const list = await http.request(
        "GET",
        `/repos/${opts.owner}/${opts.repo}/pulls?state=all&sort=updated&direction=desc&per_page=${limit}`,
    );
    if (list.status !== 200) {
        return { contexts: [], error: `HTTP ${list.status} al listar pull requests` };
    }
    const found = new Set();
    for (const pr of list.body ?? []) {
        const sha = pr?.head?.sha;
        if (!sha) continue;
        const runs = await http.request(
            "GET",
            `/repos/${opts.owner}/${opts.repo}/commits/${sha}/check-runs?per_page=100`,
        );
        if (runs.status !== 200) continue;
        for (const run of runs.body?.check_runs ?? []) {
            if (isCiJobCheck(run?.name)) found.add(run.name);
        }
        if (found.size) break;
    }
    return { contexts: [...found].sort() };
}

/**
 * Entry point, dependency-injected so the unit test can mock the HTTP layer.
 * Returns the process exit code instead of calling process.exit().
 */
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

    let http = deps.http;
    if (!http) {
        const token = (deps.resolveToken ?? resolveToken)();
        if (!token) {
            log("error: no hay token de GitHub (define GITHUB_TOKEN o GH_TOKEN, o inicia sesion en `gh`).");
            return 1;
        }
        http = createHttp({ token, fetchImpl: deps.fetchImpl });
    }

    const path = protectionPath(opts);
    const get = await http.request("GET", path);
    let current = null;
    if (get.status === 404) {
        current = null;
    } else if (get.status === 200) {
        current = get.body;
    } else {
        log(`error: GET ${path} devolvio HTTP ${get.status}: ${get.body?.message ?? "sin mensaje"}`);
        return 1;
    }

    let contexts = opts.contexts;
    if (contexts === null) {
        const discovered = await discoverContexts(http, opts, deps.discover ?? {});
        if (discovered.error) log(`aviso: ${discovered.error}; no se pudieron enumerar los contexts.`);
        contexts = discovered.contexts;
        if (!contexts.length) {
            log("aviso: ningun check-run de CI encontrado en los ultimos PRs; pasa `--contexts` explicitamente.");
        }
    }
    const payload = buildProtectionPayload(contexts);

    log(`objetivo: ${opts.owner}/${opts.repo}@${opts.branch}  [${opts.apply ? "apply" : "dry-run"}]`);
    log(`contexts requeridos: ${payload.required_status_checks.contexts.length ? payload.required_status_checks.contexts.join(", ") : "(ninguno)"}`);

    const gaps = diffProtection(current, payload);
    if (!opts.apply) {
        if (gaps.length) {
            log("gap actual frente a la proteccion recomendada:");
            for (const gap of gaps) log(`  - ${gap}`);
            log("aplica con: node scripts/apply-branch-protection.mjs --apply");
        } else {
            log("la proteccion actual ya coincide con la recomendada. No hay nada que aplicar.");
        }
        return 0;
    }

    if (!payload.required_status_checks.contexts.length) {
        log("error: no se pudo enumerar ningun status check; aborta sin escribir (usa --contexts).");
        return 1;
    }
    const put = await http.request("PUT", path, payload);
    if (put.status !== 200 && put.status !== 201) {
        log(`error: PUT ${path} devolvio HTTP ${put.status}: ${put.body?.message ?? "sin mensaje"}`);
        return 1;
    }
    const verify = await http.request("GET", path);
    if (verify.status !== 200) {
        log(`error: la verificacion GET devolvio HTTP ${verify.status}; proteccion posiblemente incompleta.`);
        return 1;
    }
    const remaining = diffProtection(verify.body, payload);
    if (remaining.length) {
        log("la verificacion post-apply no coincide:");
        for (const gap of remaining) log(`  - ${gap}`);
        return 1;
    }
    log("proteccion aplicada y verificada: el GET post-apply coincide con el payload.");
    return 0;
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

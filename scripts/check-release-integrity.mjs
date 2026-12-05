// Release integrity gate — CLI entry point (issue #195, modularised by #295).
// Parses argv, calls the core gate (lib/release-integrity.mjs), prints the result
// (lib/release-formatters.mjs). Exit codes (#275): 0 clean, 1 drift/invalid scope,
// 2 usage error. Scoped mode (#263): --scope-to limits failures; others warn (#272).

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
    runIntegrity, normalizeScopeVersion, splitScopedFindings,
    REPO_ROOT, DEFAULT_CHANGELOG,
} from "./lib/release-integrity.mjs";
import { formatTable, formatAnnotations, byVersion, printGuidance } from "./lib/release-formatters.mjs";

// Preserve the public API on the entry module: tests and any external consumers
// import these symbols from scripts/check-release-integrity.mjs.
export * from "./lib/release-integrity.mjs";
export { formatFinding, formatTable, formatWarningAnnotation, formatAnnotations, findingKind, SELF_FILE } from "./lib/release-formatters.mjs";

const isCli = process.argv[1] &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

// Issue #275: a value-taking flag with no value (last token or followed by a flag)
// is a hard usage error (exit 2), never a silent degrade or a resolve(undefined) throw.
function requireValue(argv, i, key) {
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
        const err = new Error(`${key} requires a value`);
        err.usage = true;
        throw err;
    }
    return value;
}

function parseArgs(argv) {
    const opts = { extraAllow: [] };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === "--repo-root") opts.repoRoot = resolve(requireValue(argv, i++, key));
        else if (key === "--changelog") opts.changelog = resolve(requireValue(argv, i++, key));
        else if (key === "--allow-drift") {
            opts.extraAllow.push(...requireValue(argv, i++, key).split(",").map((s) => s.trim()).filter(Boolean));
        } else if (key === "--scope-to") {
            opts.scopeTo = requireValue(argv, i++, key);
        } else {
            throw new Error(`unknown argument: ${key}`);
        }
    }
    return opts;
}

if (isCli) {
    try {
        const opts = parseArgs(process.argv.slice(2));
        let scope = null;
        if (opts.scopeTo !== undefined) {
            scope = normalizeScopeVersion(opts.scopeTo);
            if (scope === null) throw new Error(`--scope-to expects a version like 1.2.3 (got "${opts.scopeTo}")`);
        }
        const { findings, checked, exempted, exemptionSummary } = runIntegrity({
            repoRoot: opts.repoRoot ?? REPO_ROOT,
            changelogPath: opts.changelog ?? DEFAULT_CHANGELOG,
            extraAllow: opts.extraAllow,
        });
        const ex = exemptionSummary.length ? ` (exenciones documentadas: ${exemptionSummary.join(", ")})` : "";
        if (scope !== null) {
            const { scoped, warnings } = splitScopedFindings(findings, scope);
            const sortedWarnings = warnings.sort(byVersion);
            if (sortedWarnings.length) {
                if (process.env.GITHUB_ACTIONS === "true") {
                    console.log(`check-release-integrity: ${sortedWarnings.length} anomalía(s) fuera del scope (--scope-to v${scope}), anotadas como ::warning:: (issue #272):`);
                    for (const line of formatAnnotations(sortedWarnings)) console.log(line);
                } else {
                    console.log(`check-release-integrity: ${sortedWarnings.length} anomalía(s) fuera del scope (--scope-to v${scope}), solo aviso (issue #263):`);
                    for (const line of formatTable(sortedWarnings)) console.log(line);
                }
            }
            if (scoped.length === 0) {
                console.log(`check-release-integrity: v${scope} coherente (tag + CHANGELOG); ${checked} versiones de release inspeccionadas, ${sortedWarnings.length} aviso(s) fuera del scope${ex}.`);
                process.exit(0);
            }
            console.error(`check-release-integrity: DRIFT del bump actual v${scope} en ${scoped.length} hallazgo(s):`);
            for (const line of formatTable(scoped.sort(byVersion))) console.error(line);
            printGuidance(exempted, exemptionSummary);
            process.exit(1);
        }
        if (findings.length === 0) {
            console.log(`check-release-integrity: ${checked} versiones de release coherentes (tag + CHANGELOG)${ex}`);
            process.exit(0);
        }
        console.error(`check-release-integrity: DRIFT en ${findings.length} versión(es) de release:`);
        for (const line of formatTable(findings.sort(byVersion))) console.error(line);
        printGuidance(exempted, exemptionSummary);
        process.exit(1);
    } catch (error) {
        console.error(`check-release-integrity: ${error.message}`);
        // Issue #275: usage errors (flag without a value) exit 2; gate failures exit 1.
        process.exit(error.usage ? 2 : 1);
    }
}

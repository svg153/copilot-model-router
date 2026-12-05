// Presentation helpers for the release-integrity gate (issue #295). This module
// is display-only: it turns the findings produced by lib/release-integrity.mjs
// into the human-readable lines and the GitHub Actions annotations the CLI prints.
// The CLI entry point (scripts/check-release-integrity.mjs) wires these to stdout
// and stderr; the exit codes and the exact output format are unchanged.

// Issue #272: workspace-relative path used as the file= target of GitHub Actions
// ::warning:: annotations for out-of-scope findings, so the annotation renders
// against this script in the PR check summary. Kept pointing at the CLI entry so
// the annotation line is byte-identical to the pre-split behaviour.
export const SELF_FILE = "scripts/check-release-integrity.mjs";

/** One finding -> the indented `  - ...` line the gate prints for drift/anomalies. */
export function formatFinding(f) {
    if (f.kind === "orphan") {
        return `  - v${f.version}: tag huérfano → ${f.sha.slice(0, 8)} no alcanzable desde HEAD`;
    }
    if (f.kind === "wrong-tree") {
        return `  - v${f.version}: tag → ${f.sha.slice(0, 8)} (wrong tree: package.json declara v${f.treeVersion})`;
    }
    const parts = [];
    if (f.missingTag) parts.push(`falta tag v${f.version}`);
    if (f.missingChangelog) parts.push(`falta sección [${f.version}] en CHANGELOG`);
    const commit = f.sha ? ` (bump ${f.sha.slice(0, 8)})` : "";
    return `  - ${f.version}${commit}: ${parts.join(" y ")}`;
}

/** Findings -> the human-readable table (one indented line each). */
export function formatTable(findings) {
    return (findings ?? []).map(formatFinding);
}

// Issue #272: a finding's category. Drift findings (missing tag / CHANGELOG
// section) carry no explicit `kind` field, so they normalize to "drift"; orphan
// and wrong-tree findings set it. Kept in sync with formatFinding's branches.
export function findingKind(f) {
    return f?.kind ?? "drift";
}

// Issue #272: GitHub Actions workflow command that turns an out-of-scope finding
// into a ::warning:: annotation, so it shows in the check summary/annotation
// line and not only in the raw log. The path is relative to the workspace root
// so the annotation attaches to this script. version/kind are plain tokens
// (semver + category), so no workflow-command escaping is needed.
export function formatWarningAnnotation(f) {
    return `::warning file=${SELF_FILE}::version=${f?.version ?? ""} kind=${findingKind(f)}`;
}

/** Findings -> the `::warning ...` annotation lines emitted on CI. */
export function formatAnnotations(findings) {
    return (findings ?? []).map(formatWarningAnnotation);
}

/** Natural (numeric-aware) version comparator for findings. */
export const byVersion = (a, b) => a.version.localeCompare(b.version, undefined, { numeric: true });

// The closing guidance lines every failure path prints. Wording is part of the
// CLI contract (issue #232): an exemption is bound to a bump commit, so when the
// drifting commit is not the documented one the version stays listed on purpose.
export function printGuidance(exempted, exemptionSummary) {
    console.error("Cada commit 'chore(release): vX.Y.Z' debe tener su tag 'vX.Y.Z' y su sección '## [X.Y.Z]'.");
    console.error("Cada tag 'vX.Y.Z' debe apuntar a un commit alcanzable desde HEAD cuyo package.json declare X.Y.Z (issue #248).");
    if (exempted.length) {
        console.error(`Exenciones vigentes (por commit de bump): ${exemptionSummary.join(", ")}.`);
        console.error("Una exención no cubre un commit de bump distinto del documentado.");
    }
}

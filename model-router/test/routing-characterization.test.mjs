// Caracterización (issue #84): fija el comportamiento observable del API
// público de routing.mjs ANTES de dividirlo en core/persistence/diagnostics.
// Los goldens de aquí deben seguir pasando sin cambios tras el refactor: si
// alguno falla, el refactor cambió el comportamiento, no lo movió.
//
// Convención de aislamiento: COPILOT_HOME fijado antes del import dinámico.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { removeTempDir } from "./suite-helpers.mjs";

const home = await mkdtemp(join(tmpdir(), "model-router-characterization-"));
process.env.COPILOT_HOME = home;
const artifacts = join(home, "extensions", "model-router", "artifacts");
await mkdir(artifacts, { recursive: true });
const routingFile = join(artifacts, "routing.json");
const backupFile = `${routingFile}.bak`;

const routing = await import("../routing.mjs");
const {
    DEFAULT_ROUTING,
    ROUTING_FILE,
    ROUTING_BAK_FILE,
    buildFallbackCatalog,
    catalogDiagnostics,
    defaultsRouting,
    loadRouting,
    policyProse,
    resetRouting,
    routingRevision,
    saveRouting,
    toSubagentSettings,
    undoRouting,
} = routing;

after(async () => {
    await removeTempDir(home);
});

// --- core: formato del documento por defecto (formato de routing.json) -------

test("DEFAULT_ROUTING mantiene el formato exacto del documento por defecto", () => {
    assert.deepEqual(DEFAULT_ROUTING, {
        version: 1,
        providerLabels: { copilot: "GitHub Copilot" },
        roles: {
            orchestrate: { model: "deepseek-v4-flash", effort: "high" },
            plan: { model: "glm5.3-flash", effort: "max" },
            execute: { model: "qwen3.8-flash", effort: "low" },
            verify: { model: "mimo-v2.6-flash", effort: "medium" },
        },
        subagents: {
            agents: Object.fromEntries(
                ["explore", "task", "general-purpose", "code-review", "research", "security-review"].map((type) => [
                    type,
                    { model: "qwen3.8-flash", effortLevel: "low", contextTier: "inherit", modelPolicy: "required" },
                ])
            ),
            maxConcurrency: 4,
        },
    });
});

test("buildFallbackCatalog produce el catálogo mínimo estable", () => {
    assert.deepEqual(buildFallbackCatalog(), [
        {
            id: "copilot",
            label: "GitHub Copilot",
            ordering: 0,
            models: [
                { id: "claude-opus-5.5", label: "Claude Opus 5.5", tier: "high" },
                { id: "claude-haiku-5.5", label: "Claude Haiku 5.5", tier: "low" },
                { id: "gpt-5.4-mini", label: "GPT-5.4 mini", tier: "low" },
            ],
        },
    ]);
});

// --- core: política inyectada en la sesión (prose exacta) ---------------------

const PROSE_ROUTING = {
    version: 1,
    roles: {
        orchestrate: { model: "prov/orch", effort: "high", fallback: ["prov/bak"] },
        plan: { model: "prov/plan", effort: "max" },
        execute: { model: "prov/exec", effort: "low" },
        verify: { model: "prov/ver", effort: "medium" },
    },
    subagents: {
        agents: {
            explore: { model: "prov/exp", modelPolicy: "required", effortLevel: "low" },
            task: { model: "prov/task", modelPolicy: "preferred", fallback: ["prov/task-bak"] },
        },
        maxConcurrency: 4,
    },
    activeRouter: {
        name: "lane",
        displayName: "My lane",
        switching: "auto",
        routes: [
            { name: "planning", models: ["prov/plan"], effort: "max", when: "planificar el trabajo", enforcement: "required" },
            { name: "cheap", models: ["prov/exec"], when: "ediciones mecánicas", enforcement: "preferred" },
        ],
    },
};
const PROSE_CATALOG = [
    {
        id: "prov",
        label: "Prov",
        models: [
            { id: "prov/orch", tier: "high" },
            { id: "prov/exec", tier: "low", external: true },
            { id: "prov/cheap2", tier: "byok", external: true },
        ],
    },
];

const EXPECTED_PROSE = [
    "<model-routing-policy>",
    "Model routing is configured for this machine. Follow it instead of leaving model choice to Auto.",
    "- Orchestration / task decomposition / planning targets -> prov/orch (reasoning effort: high) (if it does not respond, you may also use: prov/bak)",
    "Orchestrate produces decomposition and targets for Plan; it must not implement changes.",
    "- Detailed planning / architecture / hard reasoning -> prov/plan (reasoning effort: max)",
    "- Bulk execution, searching, summarizing, mechanical edits -> prov/exec",
    "- Verification and cross-checking -> prov/ver",
    "Pinned subagent types:",
    "- explore -> prov/exp (enforced)",
    "- task -> prov/task (advisory) (if it does not respond, you may also use: prov/task-bak)",
    "Enforced (modelPolicy=required) for explore: spawning one of those subagent types always uses the pinned model, and an explicit model override is refused.",
    "Advisory (modelPolicy=preferred) for task: the pin is the default, but an explicit model override wins.",
    "Avoid these high/very-high cost models unless the task genuinely needs them: prov/orch.",
    "These models come from the second provider and are not billed against the Copilot plan, so prefer them for bulk work: prov/exec, prov/cheap2.",
    'For the plan-then-execute workflow, invoke run_dynamic_workflow with name "plan-then-execute".',
    "Do not switch the session to Auto for bulk work; Auto escalates to premium models.",
    'Active router: "My lane" (switching: auto).',
    "Routes of the active router — pick the route whose `when` criterion matches the task; if none matches, keep the role defaults above:",
    // Issue #914: PROSE_CATALOG does not contain "prov/plan", so the planning
    // route's model pin is dropped from the prose (console warning, not prompt).
    "- planning: models (none) (effort: max) (required)",
    "- cheap: models prov/exec",
    "  - planning when: planificar el trabajo",
    "  - cheap when: ediciones mecánicas",
    'With switching "auto", the plan-then-execute workflow consults a cheap decider model per stage and may override the stage model with the chosen route\'s first model.',
    'To decide a route explicitly, invoke run_dynamic_workflow with name "router-decide" and args { task }.',
    "Limitation: routing applies at delegation boundaries (subagent spawns, workflow stages, session kickoff). It cannot re-route a turn that is already in flight.",
    "</model-routing-policy>",
].join("\n");

test("policyProse emite exactamente la política capturada (fallback, budget y router activo)", () => {
    assert.equal(policyProse(PROSE_ROUTING, PROSE_CATALOG), EXPECTED_PROSE);
});

test("toSubagentSettings proyecta disabledSubagents, maxConcurrency y maxDepth", () => {
    const wire = toSubagentSettings({
        ...DEFAULT_ROUTING,
        subagents: {
            ...DEFAULT_ROUTING.subagents,
            disabledSubagents: ["research"],
            maxConcurrency: 3,
            maxDepth: 2,
        },
    });
    assert.deepEqual(wire.disabledSubagents, ["research"]);
    assert.equal(wire.maxConcurrency, 3);
    assert.equal(wire.maxDepth, 2);
    assert.deepEqual(wire.agents.explore, {
        model: "qwen3.8-flash",
        effortLevel: "low",
        contextTier: "inherit",
        modelPolicy: "required",
    });
    // Sin campos opcionales no aparecen claves nuevas en el wire.
    const plain = toSubagentSettings(DEFAULT_ROUTING);
    assert.equal("disabledSubagents" in plain, false);
    assert.equal("maxDepth" in plain, false);
});

// --- core: merge del patch (semántica de saveRouting sin tocar disco) --------

test("mergeRouting via saveRouting: null desetea campos, enteros inválidos se ignoran", async () => {
    await saveRouting({ roles: { plan: { model: "custom/plan", effort: "high" } } });
    const next = await saveRouting({
        providerLabels: { copilot: null },
        subagents: {
            agents: { explore: { modelPolicy: null } },
            maxConcurrency: 0,
            maxDepth: 2.5,
            disabledSubagents: ["research"],
        },
    });
    assert.equal("copilot" in next.providerLabels, false);
    assert.equal("modelPolicy" in next.subagents.agents.explore, false);
    assert.equal(next.subagents.maxConcurrency, 4); // 0 no es entero>0: se conserva el actual
    assert.equal("maxDepth" in next.subagents, false); // 2.5 no es entero: no se aplica
    assert.deepEqual(next.subagents.disabledSubagents, ["research"]);
});

test("mergeRouting via saveRouting: activeRouter viaja entero, null lo borra y un patch parcial lo conserva", async () => {
    const snapshot = { name: "lane", switching: "manual", routes: [{ name: "r", models: ["m"], enforcement: "preferred" }] };
    const set = await saveRouting({ activeRouter: snapshot });
    assert.deepEqual(set.activeRouter, snapshot);
    // Un patch sin activeRouter conserva el snapshot previo (no se pierde).
    const kept = await saveRouting({ roles: { verify: { model: "custom/verify", effort: "medium" } } });
    assert.deepEqual(kept.activeRouter, snapshot);
    const cleared = await saveRouting({ activeRouter: null });
    assert.equal("activeRouter" in cleared, false);
});

// --- persistence: revisiones, backup y undo ----------------------------------

test("routingRevision pasa de absent a hash y saveRouting escribe tmp+rename con backup", async () => {
    await rm(routingFile, { force: true });
    await rm(backupFile, { force: true });
    assert.equal(await routingRevision(), "absent");
    await saveRouting({ roles: { plan: { model: "custom/plan" } } });
    assert.match(await routingRevision(), /^[0-9a-f]{16}$/);
    const onDisk = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(onDisk.roles.plan.model, "custom/plan");
    // Sin archivo previo no hay backup; tras el segundo guardado sí (del estado bueno).
    await assert.rejects(() => readFile(ROUTING_BAK_FILE, "utf8"));
    await saveRouting({ roles: { verify: { model: "custom/verify" } } });
    const prev = JSON.parse(await readFile(ROUTING_BAK_FILE, "utf8"));
    assert.equal(prev.version, 1);
    assert.equal(prev.roles.plan.model, "custom/plan");
});

test("undoRouting intercambia archivo y backup (un paso) y falla sin backup", async () => {
    await rm(routingFile, { force: true });
    await rm(backupFile, { force: true });
    await assert.rejects(() => undoRouting(), /No hay una versión anterior/);

    await saveRouting({ roles: { plan: { model: "first/plan" } } });
    await saveRouting({ roles: { plan: { model: "second/plan" } } });
    assert.equal((await loadRouting()).roles.plan.model, "second/plan");
    const firstRaw = await readFile(backupFile, "utf8");
    const secondRaw = await readFile(routingFile, "utf8");

    const undone = await undoRouting();
    assert.equal(undone.roles.plan.model, "first/plan");
    // El swap deja el estado actual previo en el backup (undo reproducible un paso).
    assert.equal(await readFile(backupFile, "utf8"), secondRaw);
    assert.equal(await readFile(routingFile, "utf8"), firstRaw);
});

test("undoRouting rechaza un backup dañado con mensaje en español", async () => {
    await rm(routingFile, { force: true });
    await writeFile(backupFile, "{no-es-json", "utf8");
    await assert.rejects(() => undoRouting(), /dañada/);
});

test("undoRouting rechaza un no-op (backup igual al actual) en vez de devolverlo", async () => {
    await rm(routingFile, { force: true });
    await saveRouting({ roles: { plan: { model: "custom/plan" } } });
    const curRaw = await readFile(routingFile, "utf8");
    await writeFile(backupFile, curRaw, "utf8");
    await assert.rejects(() => undoRouting(), /No hay cambios que deshacer/);
});

test("resetRouting escribe los defaults por defecto y defaultsRouting no toca disco", async () => {
    await saveRouting({ roles: { plan: { model: "custom/plan" } } });
    const preview = await defaultsRouting();
    // El preview no modifica el archivo en disco.
    const onDiskBefore = await readFile(ROUTING_FILE, "utf8");
    assert.equal(JSON.parse(onDiskBefore).roles.plan.model, "custom/plan");

    const reset = await resetRouting();
    assert.equal(reset.roles.plan.model, DEFAULT_ROUTING.roles.plan.model);
    assert.equal(reset.roles.orchestrate.model, DEFAULT_ROUTING.roles.orchestrate.model);
    const onDiskAfter = JSON.parse(await readFile(ROUTING_FILE, "utf8"));
    assert.equal(onDiskAfter.roles.plan.model, DEFAULT_ROUTING.roles.plan.model);
    assert.equal(preview.roles.plan.model, DEFAULT_ROUTING.roles.plan.model);
});

// --- diagnostics: forma del objeto de diagnóstico -----------------------------

test("catalogDiagnostics fija la forma del objeto (source/fetchedAt/modelCount/providers/roles/subagents)", () => {
    const result = catalogDiagnostics(
        {
            roles: { orchestrate: { model: "byok/x" } },
            subagents: { agents: { explore: { model: "byok/x", modelPolicy: "required" } } },
        },
        {
            source: "live",
            fetchedAt: "2026-11-02T00:00:00.000Z",
            providers: [{ id: "byok", label: "BYOK", models: [{ id: "byok/x" }] }],
        }
    );
    // Issue #643 added disabledProviders (kill-switch indicator passthrough).
    assert.deepEqual(Object.keys(result).sort(), ["disabledProviders", "fetchedAt", "modelCount", "providers", "roles", "source", "subagents"]);
    assert.deepEqual(result.disabledProviders, [], "empty kill-switch lists no providers");
    assert.deepEqual(Object.keys(result.roles), ["orchestrate", "plan", "execute", "verify"]);
    assert.equal(result.roles.orchestrate.available, true);
    assert.equal(result.roles.plan.model, "");
    assert.equal(result.roles.plan.available, false);
    assert.equal(result.subagents.explore.available, true);
    assert.equal(result.subagents.explore.modelPolicy, "required");
});

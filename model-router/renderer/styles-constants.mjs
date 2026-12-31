// Style constants part 1 (extracted from styles.mjs, issue #470): root,
// layout, language toggle, header, status pills, buttons, tabs,
// tables and risk chips.
export const STYLES_BASE = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
    margin: 0;
    padding: 0 20px 48px;
    background:
        radial-gradient(900px 420px at 85% -10%,
            color-mix(in srgb, var(--color-focus-outline, #0969da) 9%, transparent), transparent 70%),
        var(--background-color-default, #ffffff);
    color: var(--text-color-default, #1f2328);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: var(--text-body-medium, 14px);
    line-height: var(--leading-body-medium, 20px);
}
header { padding: 22px 0 14px; }
.head-row { display: flex; align-items: flex-start; gap: 14px; }
/* ── Bilingüe ES/EN ───────────────────────────────────────────────────────
   Cada cadena estática vive duplicada en dos spans (.ie español, .ien
   inglés); sólo uno se muestra según html[data-lang], que fija el script
   del head al cargar y el botón ES|EN al alternar. */
html[data-lang="en"] .ie { display: none; }
html:not([data-lang="en"]) .ien { display: none; }
.lang-toggle {
    margin-left: auto; flex: none;
    display: inline-flex; align-items: center; gap: 0;
    padding: 4px 2px; background: none; border: none; cursor: pointer;
    font: inherit; font-size: 12px; letter-spacing: 0.04em; color: var(--text-color-muted, #59636e);
}
.lang-toggle:hover { color: var(--text-color-default, #1f2328); }
.lang-toggle .lt-sep { padding: 0 5px; opacity: 0.55; }
.lang-toggle .lt-opt { font-weight: 600; opacity: 0.45; }
html:not([data-lang="en"]) .lang-toggle .lt-es,
html[data-lang="en"] .lang-toggle .lt-en { opacity: 1; }
.logo {
    flex: none; width: 44px; height: 44px; border-radius: 12px;
    display: grid; place-items: center; color: #ffffff;
    background: linear-gradient(135deg, var(--color-focus-outline, #0969da), color-mix(in srgb, var(--color-focus-outline, #0969da) 55%, #8839ef));
    box-shadow: 0 4px 12px color-mix(in srgb, var(--color-focus-outline, #0969da) 35%, transparent);
}
.logo svg { display: block; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
h1 {
    margin: 0 0 4px;
    font-size: var(--text-title-large, 26px);
    font-weight: var(--font-weight-semibold, 600);
    line-height: var(--leading-title-large, 32px);
    letter-spacing: -0.015em;
}
h2 { margin: 0 0 4px; font-size: 16px; font-weight: var(--font-weight-semibold, 600); }
h3 { margin: 0 0 2px; font-size: 13px; font-weight: var(--font-weight-semibold, 600); }
p { margin: 0 0 10px; }
a { color: var(--color-focus-outline, #0969da); }
code, .mono {
    font-family: var(--font-mono, "SFMono-Regular", Consolas, "Liberation Mono", monospace);
    font-size: 12px;
}
.sub { color: var(--text-color-muted, #59636e); margin: 0; }
.muted { color: var(--text-color-muted, #59636e); }
.small { font-size: 12px; }
.tiny { font-size: 11px; }
.warn-line { color: var(--true-color-yellow, #9a6700); }
.section { margin: 0 0 26px; }
.section > .sub { margin-bottom: 12px; }

.bar-top {
    position: sticky; top: 0; z-index: 5;
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
    padding: 10px 0; margin-bottom: 4px;
    background: color-mix(in srgb, var(--background-color-default, #ffffff) 82%, transparent);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border-color-default, #d1d9e0);
}
.status {
    display: inline-flex; align-items: center; gap: 6px;
    color: var(--text-color-muted, #59636e); font-size: 12px;
    padding: 3px 10px; border-radius: 999px;
    background: var(--background-color-muted, #f6f8fa);
    border: 1px solid var(--border-color-default, #d1d9e0);
}
.status:empty { display: none; }
.status[data-tone="ok"] {
    /* Issue #993 (wave 5): verde más oscuro que --true-color-green para que el
       texto pase AA sobre el fondo color-mix 10% del chip (4.43 → 5.00). */
    color: #17753a;
    background: color-mix(in srgb, var(--true-color-green, #1a7f37) 10%, transparent);
    border-color: color-mix(in srgb, var(--true-color-green, #1a7f37) 35%, transparent);
}
.status[data-tone="warn"] {
    /* Issue #993 (wave 5): ámbar más oscuro que --true-color-yellow (4.29 → 5.12
       sobre el fondo tintado del chip). */
    color: #8a5b00;
    background: color-mix(in srgb, var(--true-color-yellow, #9a6700) 10%, transparent);
    border-color: color-mix(in srgb, var(--true-color-yellow, #9a6700) 35%, transparent);
}
.status[data-tone="err"] {
    color: var(--true-color-red, #cf222e);
    background: color-mix(in srgb, var(--true-color-red, #cf222e) 10%, transparent);
    border-color: color-mix(in srgb, var(--true-color-red, #cf222e) 35%, transparent);
}
/* El aviso de la pestaña de routers es un <p class="sub"> y setRoutersStatus ya
   le fija data-tone, pero sin estas reglas el tono no se veía nunca (issue #102):
   un fallo del refresco de routers debe notarse, no pasar desapercibido. */
.sub[data-tone="ok"] { color: var(--true-color-green, #1a7f37); }
.sub[data-tone="warn"] { color: var(--true-color-yellow, #9a6700); }
.sub[data-tone="err"] { color: var(--true-color-red, #cf222e); }

button, select, input, textarea {
    font: inherit;
    color: inherit;
    background: var(--background-color-default, #ffffff);
    border: 1px solid var(--color-input-border, var(--border-color-default, #d1d9e0));
    border-radius: 8px;
    padding: 5px 11px;
    transition: background-color .15s ease, border-color .15s ease, box-shadow .15s ease, transform .06s ease;
}
button { cursor: pointer; }
button:hover { background: var(--background-color-muted, #f6f8fa); border-color: color-mix(in srgb, var(--text-color-muted, #59636e) 40%, transparent); }
button:active { transform: translateY(1px); }
button.primary {
    background: linear-gradient(180deg, color-mix(in srgb, var(--color-accent, #0969da) 88%, #ffffff), var(--color-accent, #0969da));
    border-color: var(--color-accent, #0969da);
    color: var(--color-accent-foreground, #ffffff);
    box-shadow: 0 1px 3px color-mix(in srgb, var(--color-accent, #0969da) 40%, transparent);
}
button.primary:hover { filter: brightness(1.08); }
button.danger { color: var(--true-color-red, #cf222e); border-color: color-mix(in srgb, var(--true-color-red, #cf222e) 45%, transparent); }
button.danger:hover { background: color-mix(in srgb, var(--true-color-red, #cf222e) 8%, transparent); }
button.mini { padding: 2px 8px; font-size: 11px; border-radius: 7px; }
select { max-width: 100%; }
select:hover, input:hover, textarea:hover { border-color: color-mix(in srgb, var(--text-color-muted, #59636e) 40%, transparent); }

/* Issue #896: playground de la pestaña guía — textarea y layout del formulario. */
textarea { resize: vertical; min-height: 72px; }
.pg-controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; margin: 10px 0; }
.pg-label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--text-color-muted, #59636e); }
.pg-label-wide { flex: 1 1 320px; }
.pg-prompt { width: 100%; }

.tabs {
    display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 20px;
    padding: 4px; border-radius: 12px;
    background: color-mix(in srgb, var(--text-color-muted, #59636e) 8%, transparent);
    border: 1px solid var(--border-color-default, #d1d9e0);
}
.tabs button {
    border: 0; border-radius: 9px;
    background: transparent; padding: 7px 13px;
    color: var(--text-color-muted, #59636e);
}
.tabs button:hover {
    background: color-mix(in srgb, var(--text-color-muted, #59636e) 10%, transparent);
    color: var(--text-color-default, #1f2328);
}
.tabs button[aria-selected="true"] {
    color: var(--color-focus-outline, #0969da);
    background: var(--background-color-default, #ffffff);
    box-shadow: 0 1px 4px rgba(0, 0, 0, .12);
    font-weight: var(--font-weight-semibold, 600);
}
.panel { display: none; }
.panel[data-active="true"] { display: block; animation: panelIn .22s ease; }
.guide-tabpanel { display: none; }
.guide-tabpanel[data-active="true"] { display: block; }
.guide-tabpanel[hidden] { display: none; }
@keyframes panelIn {
    from { opacity: 0; transform: translateY(5px); }
    to { opacity: 1; transform: none; }
}

table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--border-color-default, #d1d9e0); }
th {
    position: sticky; top: 0; z-index: 1;
    background: var(--background-color-muted, #f6f8fa);
    font-size: 11px; text-transform: uppercase; letter-spacing: .04em;
    color: var(--text-color-muted, #59636e); font-weight: var(--font-weight-semibold, 600);
}
th.sortable { cursor: pointer; user-select: none; }
th.sortable:hover { color: var(--text-color-default, #1f2328); }
th.sortable:focus-visible { outline: 2px solid var(--color-focus-outline, #0969da); outline-offset: -2px; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
.tablewrap {
    max-height: 440px; overflow: auto;
    border: 1px solid var(--border-color-default, #d1d9e0); border-radius: 10px;
    box-shadow: 0 1px 3px rgba(0, 0, 0, .05);
}
tbody tr { transition: background-color .12s ease; }
tbody tr:nth-child(even) td { background: color-mix(in srgb, var(--text-color-muted, #59636e) 4%, transparent); }
tbody tr:hover td { background: color-mix(in srgb, var(--color-focus-outline, #0969da) 7%, transparent); }
tr.mine td { background: color-mix(in srgb, var(--color-selection, #0969da) 9%, transparent) !important; }

.chip {
    display: inline-block; padding: 1px 8px; border-radius: 999px;
    font-size: 10px; line-height: 16px; text-transform: uppercase; letter-spacing: .05em;
    font-weight: var(--font-weight-semibold, 600);
    border: 1px solid var(--border-color-default, #d1d9e0);
    background: var(--background-color-muted, #f6f8fa);
    color: var(--text-color-muted, #59636e);
}
.chip[data-tier="low"] {
    border-color: color-mix(in srgb, var(--true-color-green, #1a7f37) 40%, transparent);
    color: var(--true-color-green, #1a7f37);
    background: color-mix(in srgb, var(--true-color-green, #1a7f37) 10%, transparent);
}
.chip[data-tier="medium"] {
    border-color: color-mix(in srgb, var(--true-color-yellow, #9a6700) 40%, transparent);
    color: var(--true-color-yellow, #9a6700);
    background: color-mix(in srgb, var(--true-color-yellow, #9a6700) 10%, transparent);
}
.chip[data-tier="high"], .chip[data-tier="very_high"] {
    border-color: color-mix(in srgb, var(--true-color-red, #cf222e) 40%, transparent);
    color: var(--true-color-red, #cf222e);
    background: color-mix(in srgb, var(--true-color-red, #cf222e) 10%, transparent);
}
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; vertical-align: middle; box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .15); }

/* Selector de fallback: botón "+" y modal de catálogo */
.fb-add {
    font-size: 12px; padding: 4px 12px; border-radius: 6px; cursor: pointer;
    border: 1px dashed var(--border-color-default, #d1d9e0); background: none;
    color: var(--text-color-muted, #59636e);
}
.fb-add:hover { border-style: solid; color: var(--text-color-default, #1f2328); }
.fb-backdrop {
    position: fixed; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center;
    background: rgba(0, 0, 0, .35);
}
.fb-modal {
    width: min(480px, 92vw); max-height: 70vh; overflow-y: auto;
    border: 1px solid var(--border-color-default, #d1d9e0); border-radius: 10px;
    background: var(--background-color-raised, #ffffff);
    box-shadow: 0 12px 40px rgba(0, 0, 0, .25); padding: 0 0 8px;
}
.fb-modal-head {
    position: sticky; top: 0; z-index: 2; display: flex; justify-content: space-between; align-items: center;
    padding: 10px 14px; background: var(--background-color-raised, #ffffff);
    border-bottom: 1px solid var(--border-color-muted, #e7ebf0);
}
.fb-modal-title { font-size: 13px; }
.fb-modal-close {
    border: 0; background: none; font-size: 13px; cursor: pointer;
    min-width: 26px; min-height: 26px; border-radius: 6px;
    color: var(--text-color-muted, #59636e);
}
.fb-modal-close:hover { background: color-mix(in srgb, var(--true-color-red, #cf222e) 12%, transparent); color: var(--true-color-red, #cf222e); }
.fb-group {
    position: sticky; top: 81px; z-index: 1;
    padding: 8px 14px 5px; font-size: 11px; text-transform: uppercase; letter-spacing: .4px;
    color: var(--text-color-muted, #59636e); background: var(--background-color-raised, #ffffff);
}
.fb-opt {
    display: grid; grid-template-columns: minmax(0, 1fr) auto 22px; gap: 8px; align-items: center;
    width: 100%; text-align: left; border: 0; background: none; cursor: pointer;
    padding: 7px 14px; min-height: 34px; font-size: 13px; color: var(--text-color-default, #1f2328);
}
.fb-opt:hover { background: color-mix(in srgb, var(--color-focus-outline, #0969da) 10%, transparent); }
.fb-opt.fb-on { background: color-mix(in srgb, var(--true-color-green, #1a7f37) 9%, transparent); }
.fb-opt.fb-on:hover { background: color-mix(in srgb, var(--true-color-green, #1a7f37) 16%, transparent); }
.fb-opt-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fb-opt-meta { color: var(--text-color-muted, #59636e); font-size: 11px; white-space: nowrap; }
.fb-mark { color: var(--true-color-green, #1a7f37); font-weight: 700; text-align: center; min-height: 1em; }
.fb-empty { padding: 16px 14px; font-size: 12px; color: var(--text-color-muted, #59636e); }

/* Issue #893: responsive breakpoints for narrow webviews. Below 720px the
   Routers tab stacks each label/control grid row (the renderer sets fixed
   gridTemplateColumns inline, so the override needs !important) and the
   Comparativa tab keeps its recommendation cards in one column and its wide
   benchmarks table horizontally scrollable instead of squashing columns.
   Desktop (>=720px) rendering is untouched — the golden styles.css shows no
   change inside these selectors at full width. */
@media (max-width: 720px) {
    #panel-routers .meter { grid-template-columns: 1fr !important; }
    #panel-bench .cards { grid-template-columns: 1fr; }
    #panel-bench .tablewrap table { min-width: 640px; }
}
`;

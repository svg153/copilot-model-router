# Theming / Temas (issue #641)

> Bilingual reference (ES/EN) — how the canvas panel follows the VS Code theme.
> Referencia bilingüe (ES/EN) — cómo el panel del canvas sigue el tema de VS Code.

---

## How the panel follows the VS Code theme / Cómo el panel sigue el tema de VS Code

EN: the panel never hardcodes its palette. `model-router/renderer/styles-theme.mjs`
exports `STYLES_THEME`, a `:root` block that defines every panel variable
(`--background-color-default`, `--text-color-default`, `--border-color-default`,
`--color-accent`, `--true-color-*`, …) as `var(--vscode-<token>, <fallback>)`:

| Panel variable            | VS Code token                            | Fallback  |
| ------------------------- | ---------------------------------------- | --------- |
| `--background-color-default` | `--vscode-editor-background`         | `#ffffff` |
| `--background-color-muted`         | `--vscode-sideBar-background`    | `#f6f8fa` |
| `--background-color-raised`        | `--vscode-editorWidget-background` | `#ffffff` |
| `--text-color-default`            | `--vscode-editor-foreground`       | `#1f2328` |
| `--text-color-muted`              | `--vscode-descriptionForeground`    | `#59636e` |
| `--border-color-default`          | `--vscode-panel-border`            | `#d1d9e0` |
| `--color-input-border`            | `--vscode-input-border`           | `#d1d9e0` |
| `--color-focus-outline`           | `--vscode-focusBorder`            | `#0969da` |
| `--color-accent`                  | `--vscode-button-background`       | `#0969da` |
| `--color-accent-foreground`       | `--vscode-button-foreground`      | `#ffffff` |
| `--color-selection`               | `--vscode-list-activeSelectionBackground` | `#0969da` |
| `--true-color-green/yellow/red`   | `--vscode-charts-green/yellow/red`  | GitHub palette |

Runtime theme switching is free: webviews re-resolve the `--vscode-*` custom
properties whenever the workbench theme changes, so dark, light and
high-contrast themes — including the user's `colorCustomizations` — are picked
up without any JavaScript. Outside VS Code (the hex fallbacks) the panel keeps
its original palette. The mapping contract is pinned by
`model-router/test/styles-theme.test.mjs`; the CSS bytes stay pinned by the
goldens (`docs/golden-files.md`).

ES: el panel nunca fija su paleta a mano. `model-router/renderer/styles-theme.mjs`
exporta `STYLES_THEME`, un bloque `:root` que define cada variable del panel como
`var(--vscode-<token>, <fallback>)` (tabla arriba). Cambiar de tema en runtime es
gratis: los webviews re-resuelven las custom properties `--vscode-*` cuando el
workbench cambia de tema, así que los temas oscuro, claro y de alto contraste —
incluidas las `colorCustomizations` del usuario — se aplican sin ninguna línea de
JavaScript. Fuera de VS Code (los fallbacks hex) el panel conserva su paleta
original. El contrato de mapeo lo custodia `model-router/test/styles-theme.test.mjs`;
los bytes del CSS siguen fijados por los goldens (`docs/golden-files.md`).

---

## Adding or changing a mapping / Añadir o cambiar un mapeo

EN: add or edit the declaration in `styles-theme.mjs` only — components keep
consuming the panel variable, never the raw `--vscode-*` token. Then run the
guarded golden ritual (`npm run goldens:update -- --yes`, see
[`docs/golden-files.md`](golden-files.md)) because `STYLES` changed.

ES: añade o edita la declaración solo en `styles-theme.mjs` — los componentes
siguen consumiendo la variable del panel, nunca el token `--vscode-*` crudo.
Después ejecuta el ritual guardado de goldens (`npm run goldens:update -- --yes`,
ver [`docs/golden-files.md`](golden-files.md)) porque cambió `STYLES`.
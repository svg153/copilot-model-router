// VS Code theme sync (issue #641): the panel palette is expressed entirely
// through VS Code workbench color tokens (--vscode-*). Webviews re-resolve
// these custom properties whenever the theme changes, so dark / light /
// high-contrast themes (including workbench colorCustomizations) are followed
// at runtime with no JavaScript at all. The second fallback in every mapping
// preserves the original panel palette for contexts outside VS Code.
export const STYLES_THEME = `
/* ── VS Code theme sync (issue #641) ───────────────────────────────────
   Cada variable de la paleta del panel se define aquí contra su token del
   workbench (--vscode-*). Los webviews re-resuelven estas custom properties
   al cambiar de tema, así que claro/oscuro/alto contraste (y las
   colorCustomizations del usuario) se siguen en runtime sin JS. El segundo
   fallback conserva la paleta original del panel fuera de VS Code. */
:root {
    --background-color-default: var(--vscode-editor-background, #ffffff);
    --background-color-muted: var(--vscode-sideBar-background, #f6f8fa);
    --background-color-raised: var(--vscode-editorWidget-background, #ffffff);
    --text-color-default: var(--vscode-editor-foreground, #1f2328);
    --text-color-muted: var(--vscode-descriptionForeground, #59636e);
    --border-color-default: var(--vscode-panel-border, #d1d9e0);
    --border-color-muted: var(--vscode-widget-border, #e7ebf0);
    --color-input-border: var(--vscode-input-border, var(--vscode-panel-border, #d1d9e0));
    --color-focus-outline: var(--vscode-focusBorder, #0969da);
    --color-accent: var(--vscode-button-background, #0969da);
    --color-accent-foreground: var(--vscode-button-foreground, #ffffff);
    --color-selection: var(--vscode-list-activeSelectionBackground, #0969da);
    --true-color-green: var(--vscode-charts-green, #1a7f37);
    --true-color-yellow: var(--vscode-charts-yellow, #9a6700);
    --true-color-red: var(--vscode-charts-red, #cf222e);
}
`;

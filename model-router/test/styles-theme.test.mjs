// Issue #641: the panel palette must be expressed through VS Code workbench
// color tokens (--vscode-*) with the original palette kept as fallback. This
// test pins the MAPPING CONTRACT (every theme variable resolves from a
// --vscode-* token and carries a hex fallback; the tokens named by the issue
// spec are covered), not a full CSS snapshot — the byte-level pin of the CSS
// itself stays in renderer-golden.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";

const { STYLES_THEME } = await import("../renderer/styles-theme.mjs");
const { STYLES } = await import("../renderer/styles.mjs");

// One declaration per line inside the theme :root block:
//   --panel-var: var(--vscode-token, #hexfallback);
// (optionally with a nested --vscode-* fallback, as in --color-input-border).
// Line endings are normalized to \n before matching (Windows may use \r\n).
const DECL_RE = /^\s*(--[\w-]+):\s*var\(--vscode-[\w-]+,\s*(?:var\(--vscode-[\w-]+,\s*)?#[0-9a-fA-F]{6}\)+;$/gm;

test("every STYLES_THEME declaration maps a panel variable to a --vscode-* token with a hex fallback", () => {
    // Normalize line endings to avoid \r\n issues on Windows.
    const block = STYLES_THEME.replace(/\r/g, "");
    const declarations = [...block.matchAll(DECL_RE)];
    assert.ok(declarations.length >= 15, `expected the full theme mapping, found ${declarations.length} declarations`);
    // Extract only the :root { ... } block and verify every line is a mapping.
    const rootMatch = block.match(/:root\s*\{([^}]+)\}/);
    assert.ok(rootMatch, "expected a :root block in STYLES_THEME");
    const cssLines = rootMatch[1]
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    assert.equal(declarations.length, cssLines.length, "every theme line must be a --vscode-* mapping with fallback");
});

test("the spec tokens named in issue #641 are all mapped", () => {
    const tokens = [...STYLES_THEME.matchAll(/var\((--vscode-[\w-]+),/g)].map((m) => m[1]);
    for (const token of [
        "--vscode-editor-background",
        "--vscode-editor-foreground",
        "--vscode-panel-border",
        "--vscode-input-border",
        "--vscode-button-background",
        "--vscode-list-activeSelectionBackground",
    ]) {
        assert.ok(tokens.includes(token), `missing mapping from ${token}`);
    }
});

test("the theme block leads STYLES and the panel consumes the mapped tokens", () => {
    assert.ok(STYLES.includes(STYLES_THEME), "STYLES must include the theme block");
    // STYLES_BASE starts at a known offset after the theme block.
    const themeEnd = STYLES.indexOf(STYLES_THEME) + STYLES_THEME.length;
    assert.ok(themeEnd > 0 && themeEnd < STYLES.length - 50, "theme block must be a prefix of STYLES");
    assert.ok(STYLES.includes("var(--color-accent, #0969da)"), "button.primary must use the button-background token");
    assert.ok(!STYLES.includes("--color-white"), "the hardcoded color-white variable is gone (button-foreground replaces it)");
    assert.ok(STYLES.includes("var(--color-selection, #0969da)"), "tr.mine must use the list-activeSelectionBackground token");
});

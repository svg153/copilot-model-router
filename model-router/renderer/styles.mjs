// Static CSS for the canvas (split from renderer.mjs, issue #13).
// Issue #470: the CSS itself lives in styles-constants.mjs and
// styles-modals.mjs; issue #641 prepends styles-theme.mjs, which maps the
// VS Code workbench color tokens onto the panel palette. This module keeps
// the STYLES export that the renderer and the golden pins consume.
import { STYLES_THEME } from "./styles-theme.mjs";
import { STYLES_BASE } from "./styles-constants.mjs";
import { STYLES_MODALS } from "./styles-modals.mjs";

export const STYLES = STYLES_THEME + STYLES_BASE + STYLES_MODALS;

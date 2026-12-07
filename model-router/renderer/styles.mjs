// Static CSS for the canvas (split from renderer.mjs, issue #13).
// Issue #470: the CSS itself lives in styles-constants.mjs and
// styles-constants-2.mjs; this module keeps the STYLES export that the
// renderer and the golden pins consume.
import { STYLES_BASE } from "./styles-constants.mjs";
import { STYLES_MODALS } from "./styles-constants-2.mjs";

export const STYLES = STYLES_BASE + STYLES_MODALS;

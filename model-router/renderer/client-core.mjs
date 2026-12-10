// Client section "core: boot, dom helpers, formatting, filtering, scoring".
// The section lives in domain fragments under ./core-*.mjs (issue #448); their
// verbatim concatenation reproduces the golden-pinned bytes exactly.
// CATALOG_FILTER_SRC is the single source of the catalog filter (issue #106);
// it is interpolated at the same position so the shipped bytes stay identical.
import { CATALOG_FILTER_SRC } from "./catalog-filter.mjs";
import { CORE_STATE } from "./core-state.mjs";
import { CORE_DOM } from "./core-dom.mjs";
import { CORE_FORMAT } from "./core-format.mjs";
import { CORE_FILTERING } from "./core-filtering.mjs";
import { CORE_FILTER_UI } from "./core-filter-ui.mjs";
import { CORE_SCORE } from "./core-scoring.mjs";
import { CORE_COST } from "./core-cost.mjs";
import { CORE_PANELS } from "./core-panels.mjs";

export const CLIENT_CORE =
    CORE_STATE +
    CORE_DOM +
    CORE_FORMAT +
    CORE_FILTERING +
    CATALOG_FILTER_SRC +
    CORE_FILTER_UI +
    CORE_SCORE +
    CORE_COST +
    CORE_PANELS;

// Issue #500: high-level barrel for the routing domain.
//
// Groups the routing tab, the saved-routers tab (client-routers.mjs, which
// re-joins client-routers-core.mjs internally) and the interaction layer
// (client-actions.mjs, which embeds client-modal.mjs and client-sse.mjs)
// behind a single import. Re-exports only; no behavior changes, so the golden
// pins on the individual client-*.mjs modules stay byte-identical.

export { CLIENT_ROUTING } from "./client-routing.mjs";
export { CLIENT_ROUTERS } from "./client-routers.mjs";
export { CLIENT_ACTIONS } from "./client-actions.mjs";

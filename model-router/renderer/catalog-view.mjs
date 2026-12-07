// Issue #500: high-level barrel for the catalog domain.
//
// Groups the modules that back the catalog/benchmarks/guide tabs — including
// the shared core (state, DOM, formatting, filtering, scoring) that every tab
// relies on — behind a single import so consumers (index.mjs, tests) pull one
// module instead of five. Re-exports only; no behavior changes, so the golden
// pins on the individual client-*.mjs modules stay byte-identical.

export { CLIENT_CORE } from "./client-core.mjs";
export { CLIENT_CATALOG } from "./client-catalog.mjs";
export { CLIENT_BENCH } from "./client-bench.mjs";
export { CLIENT_GUIDE } from "./client-guide.mjs";

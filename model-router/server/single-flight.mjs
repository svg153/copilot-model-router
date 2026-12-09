/**
 * server/single-flight.mjs -- Backward-compatible re-export shim.
 *
 * The single-flight coalescer moved to the neutral core module
 * model-router/single-flight.mjs (issue #836) so core modules can import it
 * without inverting the layering (core -> server). This shim keeps the
 * historical import path working for existing consumers; prefer importing
 * from ../single-flight.mjs directly.
 */
export { singleFlight, stableContextKey } from "../single-flight.mjs";

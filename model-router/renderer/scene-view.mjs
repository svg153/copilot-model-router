// Issue #500: high-level barrel for the 3D scene domain.
//
// client-scene.mjs stays the assembler that concatenates its chunks
// (client-scene-render.mjs) back byte-identically; this barrel only re-exports
// the assembled CLIENT_SCENE so consumers import one module instead of two.

export { CLIENT_SCENE } from "./client-scene.mjs";

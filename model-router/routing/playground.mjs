// Issue #896: playground dry-run — pure decision simulation.
//
// The playground answers "which route/model would this router pick for this
// prompt?" WITHOUT running the real decider: no LLM delegation, no provider
// call, no disk write. It scores each route's free text (name, when, guidance)
// against the prompt's words, picks the best-scoring route (ties and total
// misses fall back to the first route, deterministically), and reuses the
// exact same answer-parsing path as the real decider (parseRouteDecision) so
// the simulated decision has the same shape { route, model, effort, reason }.

import { ClientError } from "./errors.mjs";
import { hasPromptUnsafeContent } from "./prompt-safety.mjs";
import { parseRouteDecision } from "./routers.mjs";

// Tokens shorter than this carry no routing signal ("o", "de", "la", …).
const PLAYGROUND_TOKEN_MIN = 3;

/** Lowercase + strip accents so "Diseñar" and "disenar" score identically. */
function playgroundNormalize(text) {
    return String(text)
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
}

/** Unique meaningful tokens of a prompt, in first-seen order (deterministic). */
function playgroundTokens(text) {
    const seen = new Set();
    for (const token of playgroundNormalize(text).split(/[^a-z0-9]+/)) {
        if (token.length >= PLAYGROUND_TOKEN_MIN) seen.add(token);
    }
    return [...seen];
}

/**
 * Simulates the router's decision for a prompt — the playground's core.
 *
 * Input validation mirrors the import trust boundary (#879): an empty prompt
 * and prompt-unsafe content (control characters or a forged
 * `<model-routing-policy>` delimiter) are curated ClientErrors, never guesses.
 *
 * Scoring is deterministic: each route's name/when/guidance is tokenized the
 * same way as the prompt, and the route with the most matched tokens wins;
 * ties and zero-match prompts resolve to the first route with an explicit
 * reason, so the same prompt always yields the same decision.
 *
 * @param {import("./types.mjs").RouterDoc | null | undefined} router
 * @param {unknown} prompt - raw prompt text from the playground UI.
 * @returns {{ router: string, route: string, model: string | null, effort: string | null, reason: string }}
 */
export function simulateRouteDecision(router, prompt) {
    const text = typeof prompt === "string" ? prompt.trim() : "";
    if (!text) {
        throw new ClientError(
            "Escribe un prompt para simular la decisión de enrutado.",
            "playground-empty-prompt"
        );
    }
    if (hasPromptUnsafeContent(text)) {
        throw new ClientError(
            "El prompt incluye contenido inseguro para prompts (caracteres de control o delimitadores de política); retíralo antes de simular.",
            "playground-prompt-unsafe"
        );
    }
    if (!router || typeof router !== "object" || !Array.isArray(router.routes) || !router.routes.length) {
        throw new ClientError("El router no tiene rutas válidas que simulator.", "router-no-valid-routes");
    }

    const tokens = playgroundTokens(text);
    let bestRoute = router.routes[0];
    let bestMatched = [];
    for (const route of router.routes) {
        const haystack = playgroundNormalize(
            [route.name, route.when, route.guidance].filter((value) => typeof value === "string").join(" ")
        );
        const matched = tokens.filter((token) => haystack.includes(token));
        // Strictly greater keeps the first route on ties: deterministic.
        if (matched.length > bestMatched.length) {
            bestRoute = route;
            bestMatched = matched;
        }
    }

    const reason = bestMatched.length
        ? `Playground (dry-run): la ruta coincide con las palabras «${bestMatched.join(", ")}» del prompt.`
        : "Playground (dry-run): ninguna ruta coincide con el prompt; se elige la primera ruta por defecto.";

    // Reuse the real decider's parsing so the simulated answer is built exactly
    // like a decider answer: same case-insensitive route match, same fields.
    const decision = parseRouteDecision(JSON.stringify({ route: bestRoute.name, reason }), router);
    if (!decision) {
        // Unreachable: bestRoute came from router.routes, so the match cannot fail.
        throw new ClientError(
            "La simulación no pudo resolver la ruta elegida.",
            "playground-simulation-failed"
        );
    }
    return {
        router: typeof router.name === "string" ? router.name : "",
        route: decision.route,
        model: decision.model,
        effort: decision.effort,
        reason: decision.reason,
    };
}

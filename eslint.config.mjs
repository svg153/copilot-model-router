/**
 * ESLint flat config (issue #199).
 *
 * Dependency-light on purpose: the rule set is enumerated inline instead of
 * `extends: ["js/recommended"]`, because that string requires the `@eslint/js`
 * package. This repo is zero-runtime-dependency and its only devDependency is
 * eslint itself, so eslint's JavaScript recommended set is listed explicitly
 * below (same rules, no extra install). Formatting/style rules are intentionally
 * absent: the project has no formatter and this issue excludes adding one.
 *
 * Target: ESM (`"type": "module"`) on Node >= 20.
 */

// Node runtime globals, declared inline (no `globals` package) so `no-undef`
// stays meaningful. `globalThis`, `JSON`, `Promise`, `Error`, etc. come from
// ecmaVersion.
const nodeGlobals = {
  process: "readonly",
  console: "readonly",
  Buffer: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  TextDecoder: "readonly",
  TextEncoder: "readonly",
  AbortController: "readonly",
  AbortSignal: "readonly",
  fetch: "readonly",
  setTimeout: "readonly",
  clearTimeout: "readonly",
  setInterval: "readonly",
  clearInterval: "readonly",
  setImmediate: "readonly",
  clearImmediate: "readonly",
  structuredClone: "readonly",
  queueMicrotask: "readonly",
  // Streams API: global in Node >= 18. Used by the SSE test stubs
  // that mock fetch() response bodies (issue #467/#482).
  ReadableStream: "readonly",
};

// The active rule set: eslint's JavaScript recommended rules (all of them,
// formatting excluded by definition — recommended has none), plus
// no-constant-binary-expression from the same family. Every entry is `error`;
// options are only relaxed where the repo has an intentional idiom, and each
// relaxation is justified in the notes at the bottom of this file.
const rules = {
  // Undefined or mistyped identifiers
  "no-undef": "error",

  // Dead or reassigned bindings
  "no-unused-vars": ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_" }],
  "no-unused-labels": "error",
  "no-unused-private-class-members": "error",
  "no-redeclare": "error",
  "no-func-assign": "error",
  "no-class-assign": "error",
  "no-const-assign": "error",
  "no-import-assign": "error",
  "no-global-assign": "error",
  "no-shadow-restricted-names": "error",
  "no-delete-var": "error",

  // Duplicated / contradictory shapes
  "no-dupe-keys": "error",
  "no-dupe-args": "error",
  "no-dupe-class-members": "error",
  "no-dupe-else-if": "error",
  "no-duplicate-case": "error",
  "no-obj-calls": "error",
  "no-new-symbol": "error",

  // Promise / async footguns that fake completion
  "no-async-promise-executor": "error",
  "no-promise-executor-return": "error",

  // Control flow that cannot do what it looks like it does
  "no-fallthrough": "error",
  "no-unreachable": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-negation": "error",
  "no-unsafe-optional-chaining": "error",
  "no-cond-assign": "error",
  "no-constant-condition": ["error", { checkLoops: false }],
  "no-constant-binary-expression": "error",
  "no-compare-neg-zero": "error",
  "no-self-assign": "error",
  "no-self-compare": "error",
  "no-sparse-arrays": "error",
  "no-invalid-regexp": "error",
  "no-empty-character-class": "error",
  "no-useless-backreference": "error",
  "no-misleading-character-class": "error",
  "no-irregular-whitespace": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
  "require-yield": "error",
  "no-unexpected-multiline": "error",
  "no-with": "error",
  "no-octal": "error",
  "for-direction": "error",
  "getter-return": "error",
  "no-setter-return": "error",
  "no-inner-declarations": "error",
  "no-loss-of-precision": "error",
  "no-regex-spaces": "error",

  // Exception handling that hides the original error
  "no-ex-assign": "error",
  "no-useless-catch": "error",
  "no-empty": ["error", { allowEmptyCatch: true }],
  "no-empty-pattern": "error",
  "no-empty-static-block": "error",
  "no-nonoctal-decimal-escape": "error",

  // Native constructors used as functions (`Symbol()`, `BigInt()` are fine;
  // `new Number()`/`new String()` silently change identity)
  "no-new-native-nonconstructor": "error",

  // Class / inheritance correctness
  "constructor-super": "error",
  "no-this-before-super": "error",

  // Style-adjacent members of the recommended set that are also kept on: they
  // turned out to be clean on this codebase, so they cost nothing and catch
  // real bugs (`no-useless-escape` inside String.raw would have silently
  // changed the bytes shipped to the canvas).
  "no-case-declarations": "error",
  "no-control-regex": "error",
  "no-extra-boolean-cast": "error",
  "no-prototype-builtins": "error",
  "no-useless-escape": "error",
  "no-debugger": "error",

  // Hygiene rule added by #444: files must end with a newline (the coverage
  // and workflow-pin guards proved byte-level drift is real). Only JS files
  // are linted, so the ignore list above already keeps vendor/generated
  // artifacts out of its reach; no per-path exemptions needed.
  "eol-last": "error",

  // Excluded on purpose (not correctness rules): `no-console` — every script in
  // scripts/ prints to stdout by design, and the rule is not part of the
  // recommended set either.
};

export default [
  {
    // Not source we control or intend to police: installed deps, SHA-256
    // verified data artifacts, minified third-party vendor code, and generated
    // golden/fixture copies. Linting them yields noise instead of signal, and
    // issue #199 requires `npm run lint` to exit 0.
    ignores: [
      "node_modules/**",
      "dist/**",
      "model-router/data/**",
      "model-router/vendor/**",
      "model-router/test/__golden__/**",
      "model-router/test/fixtures/**",
    ],
  },
  {
    files: ["**/*.mjs", "**/*.js"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: nodeGlobals,
    },
    rules,
  },
  {
    // Issue #522: regression guard for the renderer. The renderer builds DOM
    // with textContent/createElement and never with raw HTML sinks; this entry
    // keeps `innerHTML`/`outerHTML` assignments and `insertAdjacentHTML` calls
    // from creeping back into model-router/renderer/**. Best-effort guard:
    // dot-notation assignments/calls only (bracket notation is out of scope);
    // model-router/test/renderer-xss-sinks.test.mjs scans the raw sources for
    // bracket-notation/document.write/createContextualFragment sinks (issue #541).
    files: ["model-router/renderer/**/*.mjs", "model-router/renderer/**/*.js"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "AssignmentExpression[left.type='MemberExpression'][left.property.name='innerHTML']",
          message:
            "Renderer code must not assign innerHTML (issue #522); build DOM with textContent/createElement instead.",
        },
        {
          selector:
            "AssignmentExpression[left.type='MemberExpression'][left.property.name='outerHTML']",
          message:
            "Renderer code must not assign outerHTML (issue #522); build DOM with textContent/createElement instead.",
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='insertAdjacentHTML']",
          message:
            "Renderer code must not call insertAdjacentHTML (issue #522); build DOM with textContent/createElement instead.",
        },
      ],
    },
  },
];

/*
 * Deliberate deviations from eslint's JavaScript recommended set (issue #199):
 *
 * - no-console: not a recommended rule, and every CLI script in scripts/ prints
 *   to stdout by design. Kept off so the gate stays about correctness.
 * - no-empty uses `allowEmptyCatch`: best-effort teardown (EBUSY-safe temp-dir
 *   cleanup, `.catch(() => {})` on socket teardown) swallows errors on purpose.
 * - no-unused-vars uses `args: "none"` and `caughtErrors: "none"`: several
 *   server/router callbacks must take an `(err)`/`(payload)` parameter to match
 *   the call signature; ignoring it is not dead code. Vars prefixed with `_` are
 *   allowed for the same reason.
 * - no-constant-condition uses `checkLoops: false`: the e2e/renderer harnesses
 *   poll with `while (true)` plus an internal deadline, which is the idiom.
 * - no-control-regex stays on; the one place that matches control characters on
 *   purpose (the router-name fuzz oracle) carries an inline disable with a
 *   justification instead of a global exemption.
 *
 * Everything else in the set is active and green on this repo, so no rule was
 * silenced to make the gate pass.
 */


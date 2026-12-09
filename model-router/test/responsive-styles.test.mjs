// Issue #893: the canvas must stay usable in narrow webviews. The contract
// pinned here is the responsive block itself — a width media query that stacks
// the Routers tab grid rows and keeps the Comparativa tab's cards/table usable
// — so removing it (or narrowing it to a different mechanism) fails here,
// while the byte-level pin of the CSS stays in renderer-golden.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";

const { STYLES } = await import("../renderer/styles.mjs");

const css = STYLES.replace(/\r/g, "");

// Extract the width media query for the responsive breakpoint.
const widthQuery = /@media\s*\(max-width:\s*720px\)\s*\{([\s\S]*?)\n\}/;

test("STYLES contains a max-width media query for the responsive layout", () => {
    const match = css.match(widthQuery);
    assert.ok(match, "expected an @media (max-width: 720px) block in STYLES");
    const block = match[1];
    // Routers tab: the fixed inline grid-template-columns must be overridden
    // (stacked single column) — the inline style requires !important.
    assert.match(block, /#panel-routers\s+\.meter\s*\{[^}]*grid-template-columns:\s*1fr\s*!important/,
        "Routers tab meter rows must stack into a single column below 720px");
    // Comparativa tab: recommendation cards collapse to one column.
    assert.match(block, /#panel-bench\s+\.cards\s*\{[^}]*grid-template-columns:\s*1fr/,
        "Comparativa cards must collapse to a single column below 720px");
    // Comparativa tab: the wide benchmarks table keeps a minimum width so
    // .tablewrap scrolls it horizontally instead of squashing columns.
    assert.match(block, /#panel-bench\s+\.tablewrap\s+table\s*\{[^}]*min-width:\s*640px/,
        "Comparativa table must keep min-width 640px for horizontal scroll below 720px");
});

test("the responsive rules are scoped to the Routers and Comparativa panels", () => {
    const match = css.match(widthQuery);
    assert.ok(match, "expected an @media (max-width: 720px) block in STYLES");
    const block = match[1];
    // No unscoped overrides: stacking must not leak to the Routing/Catalog tabs.
    assert.doesNotMatch(block, /^\s*\.meter\s*\{/m,
        "the .meter override must stay scoped to #panel-routers");
    assert.doesNotMatch(block, /^\s*\.cards\s*\{/m,
        "the .cards override must stay scoped to #panel-bench");
});

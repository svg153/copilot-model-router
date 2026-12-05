#!/usr/bin/env node
// Check internal markdown links in docs/ resolve to existing files.
// Usage: node scripts/check-links.mjs [docs-dir]
// Exits 0 if all internal links are valid, 1 otherwise.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, resolve, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const docsDir = process.argv[2] ? resolve(process.argv[2]) : join(repoRoot, "docs");

const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

let errors = 0;

function walkDir(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkDir(full));
    } else if (entry.name.endsWith(".md")) {
      results.push(full);
    }
  }
  return results;
}

const mdFiles = walkDir(docsDir);

for (const file of mdFiles) {
  const content = readFileSync(file, "utf-8");
  const baseDir = dirname(file);
  let match;

  while ((match = LINK_RE.exec(content)) !== null) {
    const target = match[2];

    // Skip external URLs, mailto, anchors-only, and empty targets
    if (/^(https?:|mailto:|#|javascript:)/i.test(target)) continue;
    if (!target || target.trim() === "") continue;

    // Resolve relative to the markdown file's directory
    const resolved = isAbsolute(target) ? target : resolve(baseDir, target);

    if (!existsSync(resolved)) {
      const rel = file.slice(repoRoot.length + 1);
      console.error(`BROKEN: ${rel} -> ${target} (resolved: ${resolved.slice(repoRoot.length + 1)})`);
      errors++;
    }
  }
}

if (errors > 0) {
  console.error(`\n${errors} broken internal link(s) found.`);
  process.exit(1);
} else {
  console.log(`OK: ${mdFiles.length} markdown files checked, no broken internal links.`);
  process.exit(0);
}
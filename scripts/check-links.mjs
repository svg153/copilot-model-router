#!/usr/bin/env node
// Check internal markdown links in docs/ resolve to existing files.
// Usage: node scripts/check-links.mjs [docs-dir]
// Exits 0 if all internal links are valid, 1 otherwise.
//
// Path traversal defense (#359): a link that resolves outside the repo root
// (e.g. `../../etc/passwd`) is reported and never stat'd, so the checker
// cannot be used as a path-existence oracle for files outside the repo.

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, resolve, dirname, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isWithinRepo } from "./lib/path-contained.mjs";

export { isWithinRepo };

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const docsDir = process.argv[2] ? resolve(process.argv[2]) : join(repoRoot, "docs");

const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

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

// Path containment (issue #372): isWithinRepo now lives in the shared
// scripts/lib/path-contained.mjs and is re-exported above. It resolves both
// sides and, on win32, compares case-insensitively.

/**
 * Scan markdown files under docsDir for internal links that either escape the
 * repo root or point at a non-existent path inside it.
 * Returns { checked, problems, files } where problems is a list of human-readable
 * error strings (BROKEN: for missing files, OUTSIDE: for traversal attempts) and
 * files is the list of markdown files that were scanned.
 */
export function checkLinks(docsDirArg = docsDir, repoRootArg = repoRoot) {
  const problems = [];
  let checked = 0;

  const files = walkDir(docsDirArg);
  for (const file of files) {
    const content = readFileSync(file, "utf-8");
    const baseDir = dirname(file);
    const rel = file.slice(repoRootArg.length + 1);
    let match;

    while ((match = LINK_RE.exec(content)) !== null) {
      const target = match[2];

      // Skip external URLs, mailto, anchors-only, javascript:, and empty targets
      if (/^(https?:|mailto:|#|javascript:)/i.test(target)) continue;
      if (!target || target.trim() === "") continue;

      checked++;

      // Resolve relative to the markdown file's directory
      const resolved = isAbsolute(target) ? resolve(target) : resolve(baseDir, target);

      // Containment check: never probe paths outside the repo root.
      if (!isWithinRepo(resolved, repoRootArg)) {
        problems.push(`OUTSIDE: ${rel} -> ${target} (escapes repo root)`);
        continue;
      }

      if (!existsSync(resolved)) {
        problems.push(`BROKEN: ${rel} -> ${target} (resolved: ${resolved.slice(repoRootArg.length + 1)})`);
      }
    }
  }

  return { checked, problems, files };
}

// ── Main ────────────────────────────────────────────────────────────────────

const isMain = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const { checked, problems, files } = checkLinks(docsDir, repoRoot);

  for (const p of problems) console.error(p);

  if (problems.length > 0) {
    console.error(`\n${problems.length} broken or out-of-repo internal link(s) found.`);
    process.exit(1);
  } else {
    console.log(`OK: ${files.length} markdown files checked, ${checked} internal links valid.`);
    process.exit(0);
  }
}

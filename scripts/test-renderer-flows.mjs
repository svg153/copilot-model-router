// npm run e2e:renderer — the renderer-flows e2e suites (#147).
// Node's --test argument handling is not uniform across versions/shells:
// Node 20 expands a directory argument recursively, Node 22 misreads a
// trailing-slash directory as a module entry, and npm on Windows hands
// unexpanded globs to cmd (Node 20 --test cannot expand them either, #393).
// Enumerating the flow test files here and passing explicit paths is the one
// form every OS/Node combination agrees on, and new flow files are picked up
// automatically.
import { readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

const dir = join("model-router", "test", "renderer-flows");
const files = readdirSync(dir)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => join(dir, name));

if (files.length === 0) {
  console.error(`no *.test.mjs files found in ${dir}`);
  process.exit(1);
}

const child = spawn(process.execPath, ["--test", ...files], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));

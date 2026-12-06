// Syntax smoke: `node --check` sobre todos los .mjs del repo (sin node_modules).
// No ejecuta nada: solo valida que el parseo ESM es correcto, así el CI
// cachea sintaxis inválida antes de merge (#79).
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith('.mjs')) yield full;
  }
}

const files = [...walk(root)].sort();
let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    console.log(`ok  ${relative(root, file)}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${relative(root, file)}`);
    console.error(String(err.stderr || err.message).trim());
  }
}
console.log(`smoke: ${files.length - failed}/${files.length} .mjs pass node --check`);
if (failed > 0) process.exit(1);

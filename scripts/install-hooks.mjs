#!/usr/bin/env node
// Issue #788: instalador opt-in de git hooks.
//
// Nada se instala automáticamente: quien quiera el gate previo al push
// ejecuta `npm run hooks`, que apunta `core.hooksPath` al directorio
// versionado `.githooks/` para que el hook `pre-push` lance
// `npm run check:prepush` antes de cada push.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const HOOKS_PATH = '.githooks';

/**
 * Point `core.hooksPath` at `.githooks` for the repository rooted at `cwd`.
 * Returns `{ ok, message }`; never throws.
 */
export function installHooks(cwd = repoRoot) {
  const hook = resolve(cwd, HOOKS_PATH, 'pre-push');
  if (!existsSync(hook)) {
    return { ok: false, message: `Falta el hook ${HOOKS_PATH}/pre-push (esperado en ${hook}).` };
  }
  const res = spawnSync('git', ['config', 'core.hooksPath', HOOKS_PATH], {
    cwd,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    const detail = String(res.stderr || res.error || '').trim();
    return { ok: false, message: `git config core.hooksPath falló: ${detail}` };
  }
  return {
    ok: true,
    message:
      `core.hooksPath = ${HOOKS_PATH} configurado: el hook pre-push ejecutará ` +
      '`npm run check:prepush`. Para desactivar: git config --unset core.hooksPath',
  };
}

const isMain = process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const { ok, message } = installHooks();
  console.log(message);
  process.exit(ok ? 0 : 1);
}

/**
 * Launch the real-runtime test through the running Desktop Electron binary.
 * `ELECTRON_RUN_AS_NODE=1` makes app.asar readable as a module filesystem.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const executable = process.env.DSH_NODE_EXECUTABLE;
if (!executable || !fs.existsSync(executable)) {
  console.error('DSH_NODE_EXECUTABLE is not set or does not exist');
  process.exit(2);
}

const result = spawnSync(
  executable,
  ['--test', path.join(here, 'runtime.test.mjs')],
  {
    cwd: path.resolve(here, '..'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
  },
);
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);

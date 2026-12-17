// Rebuilds the package of the import tests, e2e/fixtures/v2/espacio-1.zip: what the exporter of this
// checkout writes of the space of an updated installation of the v1, which is the fixture of
// scripts/fixture-v1.mjs. What it holds is said in fixtures/v1/fixture.json, so a new fixture v1 needs
// a new package.
//
//   node scripts/fixture-package.mjs           (npm run fixture:package)
//
// Run it when PACKAGE_VERSION of api/src/spaces/package/package-format.ts goes up, and commit what it
// leaves. Not for a column that is new: the package there is, of an older migration than the checkout, is
// what shows that the packages people keep are still read.
//
// What it does, in order:
//   1. Makes a stack with scripts/stack.mjs upgrade, from the fixture v1: Docker Compose project
//      "support-fixture-package" (FIXTURE_PACKAGE_PROJECT), port 4332 (FIXTURE_PACKAGE_PORT).
//   2. Exports its space in the api container, as a person does with the command of the server:
//      node dist/cli.js space:export espacio-1. Without encryption, and so without passwords.
//   3. Replaces e2e/fixtures/v2/espacio-1.zip with it.
//   4. Removes the stack, also when a step failed.
//
// In Node and not in a shell script, like stack.mjs: it runs the same in PowerShell, Git Bash and Linux.
import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const e2eDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(e2eDir, 'fixtures', 'v2', 'espacio-1.zip');
const PROJECT = process.env.FIXTURE_PACKAGE_PROJECT?.trim() || 'support-fixture-package';
const PORT = process.env.FIXTURE_PACKAGE_PORT?.trim() || '4332';
/** The slug the update gives the space of the v1. */
const SPACE = 'espacio-1';
/** Over this the fixture stops being small; the script warns. */
const SIZE_BUDGET_BYTES = 1024 * 1024;

const log = (message) => console.error(`[paquete] ${message}`);

/** scripts/stack.mjs, which checks the project and the port, on a stack of this script. What it says goes to the terminal. */
function stack(...args) {
  const { status } = spawnSync(process.execPath, [join(e2eDir, 'scripts', 'stack.mjs'), ...args], {
    cwd: e2eDir,
    env: { ...process.env, E2E_PROJECT: PROJECT, E2E_PORT: PORT },
    stdio: 'inherit',
  });
  return status === 0;
}

function docker(...args) {
  const { status, stdout, stderr, error } = spawnSync('docker', args, { encoding: 'utf8' });
  if (error) throw error;
  if (status !== 0) throw new Error(`docker ${args[0]} falló:\n${stderr.trim()}`);
  return stdout.trim();
}

function main() {
  if (!stack('upgrade', '--dump', join('fixtures', 'v1', 'soporte-v1.dump'), '--uploads', join('fixtures', 'v1', 'adjuntos'))) throw new Error('No se pudo levantar la pila desde el fixture v1.');
  const api = docker('ps', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', 'label=com.docker.compose.service=api', '--format', '{{.Names}}');
  log(`Exportando el espacio «${SPACE}»…`);
  const inContainer = docker('exec', api, 'node', 'dist/cli.js', 'space:export', SPACE, '--out', '/tmp');
  mkdirSync(dirname(target), { recursive: true });
  docker('cp', `${api}:${inContainer}`, target);
  const { size } = statSync(target);
  log(`Listo: fixtures/v2/espacio-1.zip (${size} bytes).`);
  if (size > SIZE_BUDGET_BYTES) log(`AVISO: pasa de ${SIZE_BUDGET_BYTES} bytes, y va en el repositorio.`);
}

try {
  main();
} catch (error) {
  console.error(`[paquete] ${error.message}`);
  process.exitCode = 1;
} finally {
  if (!stack('down')) process.exitCode = 1;
}

import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const versions = join(process.env['NVM_DIR'] || join(homedir(), '.nvm'), 'versions/node');
const candidates = (await readdir(versions, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && entry.name.startsWith('v'))
  .map((entry) => join(versions, entry.name));

if (candidates.length === 0) {
  throw new Error(`No nvm Node installations found in ${versions}`);
}

const run = (command: string, args: string[], options: Parameters<typeof execFileSync>[2] = {}) =>
  execFileSync(command, args, { cwd: root, stdio: 'inherit', ...options });

const targets = [];
for (const target of candidates) {
  const nodeVersion = String(
    run(join(target, 'bin/node'), ['--version'], {
      stdio: 'pipe',
      encoding: 'utf8',
    }),
  ).trim();
  const npmVersion = String(
    run(
      join(target, 'bin/node'),
      [join(target, 'lib/node_modules/npm/bin/npm-cli.js'), '--version'],
      { stdio: 'pipe', encoding: 'utf8' },
    ),
  ).trim();
  const [nodeMajor = 0, nodeMinor = 0] = nodeVersion.slice(1).split('.').map(Number);
  if (
    nodeMajor < 22 ||
    (nodeMajor === 22 && nodeMinor < 14) ||
    Number(npmVersion.split('.')[0]) < 11
  ) {
    console.log(`Skipping Node ${nodeVersion}, npm ${npmVersion}; need Node >=22.14 and npm >=11`);
    continue;
  }
  console.log(`Target: Node ${nodeVersion}, npm ${npmVersion}`);
  targets.push(target);
}

if (targets.length === 0) {
  throw new Error('No compatible Node and npm installations were found.');
}

run('pnpm', ['--filter', '@malmhq/malm...', 'build']);
const temporary = await mkdtemp(join(tmpdir(), 'malm-reinstall-'));
try {
  const archive = join(temporary, 'malm.tgz');
  run('pnpm', ['--dir', 'apps/cli', 'pack', '--out', archive], { stdio: 'pipe' });
  for (const target of targets) {
    console.log(`Installing Malm into ${target}`);
    const env = { ...process.env, PATH: `${join(target, 'bin')}:${String(process.env['PATH'])}` };
    run(
      join(target, 'bin/node'),
      [
        join(target, 'lib/node_modules/npm/bin/npm-cli.js'),
        'install',
        '--global',
        '--prefix',
        target,
        archive,
      ],
      { env },
    );
    run(join(target, 'bin/malm'), ['--version'], { env });
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}

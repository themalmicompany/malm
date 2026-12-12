import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { missingSkillsHint, registerSkillsHint } from './skills-hint.ts';

let directory: string;
let stderr: string;
const tty = (value: boolean) => {
  for (const stream of [process.stdout, process.stdin]) {
    Object.defineProperty(stream, 'isTTY', { value, configurable: true });
  }
};
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'malm-skills-hint-')));
  vi.spyOn(process, 'cwd').mockReturnValue(directory);
  stderr = '';
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  tty(true);
});
afterEach(async () => {
  tty(false);
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const run = async (...argv: string[]) => {
  const program = new Command().option('--json').exitOverride();
  program.action(() => undefined);
  program.command('status').action(() => undefined);
  program.command('whoami').action(() => undefined);
  program
    .command('eval')
    .command('setup')
    .action(() => undefined);
  registerSkillsHint(program);
  await program.parseAsync(['node', 'malm', ...argv]);
};

test('a command in a project with an eval.json and no Skills says so once on stderr', async () => {
  await writeFile(join(directory, 'eval.json'), '{}');
  await run('whoami');
  expect(stderr.split(missingSkillsHint)).toHaveLength(2);
});

test('the hint never appears in JSON output', async () => {
  await writeFile(join(directory, 'eval.json'), '{}');
  await run('--json', 'whoami');
  expect(stderr).toBe('');
});

test('no hint without an eval.json, with managed Skills, or while running eval setup', async () => {
  await run('whoami');
  await writeFile(join(directory, 'eval.json'), '{}');
  await run('eval', 'setup');
  await run('status');
  await run();
  await mkdir(join(directory, '.agents/skills'), { recursive: true });
  await writeFile(join(directory, '.agents/skills/.malm-managed.json'), '{}');
  await run('whoami');
  expect(stderr).toBe('');
});

const postinstall = async (managed: boolean) => {
  if (managed) {
    await mkdir(join(directory, '.agents/skills'), { recursive: true });
    await writeFile(join(directory, '.agents/skills/.malm-managed.json'), '{}');
  }
  const { stderr: output } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', join(import.meta.dirname, '../postinstall.ts')],
    { env: { ...process.env, INIT_CWD: directory } },
  );
  return output;
};

test('postinstall tells a project without Skills how to add them', async () => {
  expect(await postinstall(false)).toBe(
    'Malm: run malm skills install --global to add the Malm Skills for all projects, or malm eval setup --init to add them to one project.\n',
  );
});

test('postinstall keeps the repair path and prints no hint when Skills are managed', async () => {
  expect(await postinstall(true)).toContain('project Skills were not repaired');
});

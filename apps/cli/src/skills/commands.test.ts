import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonObjectSchema } from '@malm/contracts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createCli } from '../cli.ts';
import { printError } from '../presentation.ts';

const packageRoot = join(import.meta.dirname, '../..');
let home: string;
let cwd: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-skills-home-'));
  cwd = await mkdtemp(join(tmpdir(), 'malm-skills-cwd-'));
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
  vi.stubEnv('HOME', home);
  vi.spyOn(process, 'cwd').mockReturnValue(cwd);
  for (const stream of [process.stdout, process.stdin]) {
    Object.defineProperty(stream, 'isTTY', { value: false, configurable: true });
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = undefined;
  await rm(home, { recursive: true, force: true });
  await rm(cwd, { recursive: true, force: true });
});

// Runs the real program the way `malm <argv>` does, with stdout piped (not a terminal).
const malm = async (...argv: string[]) => {
  let stdout = '';
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'malm', ...argv]);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  try {
    await createCli(packageRoot).parseAsync(argv, { from: 'user' });
  } catch (error) {
    if (!(error instanceof Error) || !('exitCode' in error) || error.exitCode !== 0) {
      printError(error instanceof Error ? error : new Error('non-error failure'), 'json');
    }
  }
  return stdout;
};

test('piped malm --help is plain text that explains Malm and points agents to the docs', async () => {
  const help = await malm('--help');
  expect(help).toContain('Malm runs agents on real tasks');
  expect(help).toContain('https://docs.malmhq.com/llms.txt');
  expect(help).toContain('malm skills install --global');
  expect(help.startsWith('Usage: malm')).toBe(true);
});

test('piped subcommand help and --version are plain text', async () => {
  expect(await malm('skills', 'install', '--help')).toContain('Usage: malm skills install');
  expect(await malm('--version')).toBe('fixture\n');
});

test('malm --help --json is one JSON result', async () => {
  const result = jsonObjectSchema.parse(JSON.parse(await malm('--help', '--json')));
  expect(result['ok']).toBe(true);
  expect(JSON.stringify(result['data'])).toContain('Malm runs');
});

test('skills install --global writes the Skills under HOME and nothing in the directory', async () => {
  const result: unknown = JSON.parse(await malm('skills', 'install', '--global', '--json'));
  expect(result).toMatchObject({
    ok: true,
    data: { ready: true, skills: { status: 'installed' } },
    next: 'Restart your agent so it loads the Skills.',
  });
  expect(await readdir(join(home, '.agents/skills'))).toContain('malm-eval-setup');
  expect(await readdir(cwd)).toStrictEqual([]);
});

test('skills install --global refuses a same-named Skill it does not manage', async () => {
  await mkdir(join(home, '.agents/skills/malm-eval-setup'), { recursive: true });
  await writeFile(join(home, '.agents/skills/malm-eval-setup/SKILL.md'), 'mine');
  const result: unknown = JSON.parse(await malm('skills', 'install', '--global', '--json'));
  expect(result).toMatchObject({ ok: false, error: { code: 'SKILL_CONFLICT' } });
  expect(await readdir(join(home, '.agents/skills'))).toStrictEqual(['malm-eval-setup']);
});

test('skills install --global in a terminal prints the absolute install paths', async () => {
  for (const stream of [process.stdout, process.stdin]) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  const output = await malm('skills', 'install', '--global');
  expect(output).toContain(join(home, '.agents/skills'));
  expect(output).toContain(join(home, '.claude/skills'));
  expect(output).not.toContain('~/');
});

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initializeEvaluation } from './initialize.ts';

const packageRoot = resolve('apps/cli');
let directory: string;
beforeEach(async () => {
  vi.stubEnv('MALM_API_ORIGIN', 'https://api.malmhq.com');
  directory = await realpath(await mkdtemp(join(tmpdir(), 'malm-onboarding-skills-')));
  vi.spyOn(process, 'cwd').mockReturnValue(directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

test('initialization installs the Skills under .agents/skills', async () => {
  await initializeEvaluation(packageRoot);
  expect((await readdir(join(directory, '.agents/skills'))).sort()).toStrictEqual([
    '.malm-managed.json',
    'malm-cli-management',
    'malm-eval-setup',
    'malm-evaluation',
  ]);
});

// Official docs: Claude Code reads .claude/skills (code.claude.com/docs/en/skills); Codex, Cursor and
// OpenCode read .agents/skills at project scope, so only Claude Code needs a link.
test('initialization links the Skills for Claude Code and no other agent', async () => {
  await initializeEvaluation(packageRoot);
  const link = join(directory, '.claude/skills/malm-evaluation');
  expect(await realpath(link)).toBe(join(directory, '.agents/skills/malm-evaluation'));
  expect(await readdir(directory)).not.toContain('.cursor');
  expect(await readdir(directory)).not.toContain('.opencode');
});

test('initialization refuses to overwrite an unmanaged Claude Code Skill', async () => {
  const own = join(directory, '.claude/skills/malm-evaluation');
  await mkdir(own, { recursive: true });
  await writeFile(join(own, 'SKILL.md'), 'mine');
  await expect(initializeEvaluation(packageRoot)).rejects.toMatchObject({ code: 'SKILL_CONFLICT' });
  expect(await readFile(join(own, 'SKILL.md'), 'utf8')).toBe('mine');
});

test('initialization leaves a .claude/skills that already links to .agents/skills alone', async () => {
  await mkdir(join(directory, '.claude'));
  await symlink('../.agents/skills', join(directory, '.claude/skills'), 'dir');
  await initializeEvaluation(packageRoot);
  expect(await readlink(join(directory, '.claude/skills'))).toBe('../.agents/skills');
  expect((await readdir(join(directory, '.agents/skills'))).sort()).toStrictEqual([
    '.malm-managed.json',
    'malm-cli-management',
    'malm-eval-setup',
    'malm-evaluation',
  ]);
});

test('initialization leaves the Skills intact when .claude itself links to .agents, on every run', async () => {
  await mkdir(join(directory, '.agents/skills'), { recursive: true });
  await symlink('.agents', join(directory, '.claude'), 'dir');
  await initializeEvaluation(packageRoot);
  await rm(join(directory, 'eval.json'), { force: true });
  await initializeEvaluation(packageRoot);
  expect((await readdir(join(directory, '.agents/skills'))).sort()).toStrictEqual([
    '.malm-managed.json',
    'malm-cli-management',
    'malm-eval-setup',
    'malm-evaluation',
  ]);
  expect((await lstat(join(directory, '.agents/skills/malm-evaluation'))).isDirectory()).toBe(true);
});

test('initialization recognises an absolute link from .claude/skills to .agents/skills', async () => {
  await mkdir(join(directory, '.agents/skills'), { recursive: true });
  await mkdir(join(directory, '.claude'));
  await symlink(join(directory, '.agents/skills'), join(directory, '.claude/skills'), 'dir');
  await initializeEvaluation(packageRoot);
  expect((await lstat(join(directory, '.agents/skills/malm-evaluation'))).isDirectory()).toBe(true);
});

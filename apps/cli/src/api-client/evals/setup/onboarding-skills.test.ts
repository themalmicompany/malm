import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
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

// Project init resolves compatibility roots to [] (skill-lifecycle.ts), so Claude Code, OpenCode
// and Cursor get no copy. Unconfirmed whether intended; see https://github.com/themalmicompany/malm/issues/66
test.todo('initialization also links the Skills for Claude Code, OpenCode and Cursor');

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const commands = vi.hoisted((): { outputs: string[] } => ({ outputs: [] }));
vi.mock('node:child_process', () => ({
  execFile: (
    file: string,
    _args: string[],
    _options: object,
    done: (error: Error | null, result: { stdout: string; stderr: string }) => void,
  ) => {
    // Workspace discovery asks git for its root; no repository here.
    if (file === 'git') {
      done(new Error('not a repository'), { stdout: '', stderr: '' });
      return;
    }
    done(null, { stdout: commands.outputs.shift() ?? '', stderr: '' });
  },
}));

const { updateCli } = await import('./skill-update.ts');

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'malm-update-'));
  await mkdir(join(root, '.malm'));
  await writeFile(join(root, 'eval.json'), '{}');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: '@malmhq/malm', version: '0.1.0' }),
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// The real `malm --json status` envelope: schema 2.0.0 with `skills_ready`.
const status = (ready: boolean) =>
  JSON.stringify({
    schema_version: '2.0.0',
    ok: true,
    data: {
      skills_ready: ready,
      skills: { status: 'current', package_version: '0.2.0', destinations: [] },
      project_dir: root,
    },
  });

test('update reads the status envelope the CLI emits', async () => {
  commands.outputs = ['', '0.2.0\n', status(true)];
  await expect(updateCli({ packageRoot: root, projectDir: root })).resolves.toStrictEqual({
    previous_version: '0.1.0',
    version: '0.2.0',
    ready: true,
    skills: { status: 'current', package_version: '0.2.0', destinations: [] },
  });
});

test('update fails when the updated CLI reports Skills not ready', async () => {
  commands.outputs = ['', '0.2.0\n', status(false)];
  await expect(updateCli({ packageRoot: root, projectDir: root })).rejects.toMatchObject({
    code: 'UPDATE_FAILED',
  });
});

import { afterEach, beforeEach, expect, test } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { envelopeSchema, spawnFailureSchema } from './init-options.schema.ts';
import { evaluationSetupConfigSchema } from '@malm/eval-contracts';

const run = promisify(execFile);
const entry = resolve('apps/cli/dist/index.js');
let home: string;
let directory: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'malm-init-options-'));
  directory = join(home, 'project');
  await mkdir(directory);
});
afterEach(() => rm(home, { recursive: true, force: true }));

const init = async (...args: string[]) => {
  try {
    const { stdout } = await run(
      process.execPath,
      [entry, '--json', 'eval', 'setup', '--init', ...args],
      { cwd: directory, env: { PATH: process.env['PATH'], HOME: home, MALM_API_KEY: '' } },
    );
    return { code: 0, out: envelopeSchema.parse(JSON.parse(stdout)) };
  } catch (error) {
    const failed = spawnFailureSchema.parse(error);
    return { code: failed.code, out: envelopeSchema.parse(JSON.parse(failed.stdout)) };
  }
};

test('--interface cli --source writes a valid CLI starter and names the next steps', async () => {
  const { code, out } = await init('--interface', 'cli', '--source', 'npm:semver@7.8.6');
  const config = evaluationSetupConfigSchema.parse(
    JSON.parse(await readFile(join(directory, 'eval.json'), 'utf8')),
  );
  expect({
    code,
    interface: config.interface,
    source: config.source,
    requirements: config.scenarios.flatMap((scenario) =>
      (scenario.requirements ?? []).map((item) => item.kind),
    ),
  }).toStrictEqual({
    code: 0,
    interface: { kind: 'cli', command: 'semver', readiness_args: ['--version'] },
    source: { kind: 'npm', package: 'semver', version: '7.8.6' },
    requirements: ['cli', 'call-limit'],
  });
  expect(out.next).toMatch(
    /restart your agent.*malm-eval-setup Skill.*https:\/\/docs\.malmhq\.com\/reference\/eval-json\.md/su,
  );
});

test('--command names an executable that differs from the package name', async () => {
  await init(
    '--interface',
    'cli',
    '--source',
    'npm:@anthropic-ai/claude-code@2.1.0',
    '--command',
    'claude',
  );
  const config = evaluationSetupConfigSchema.parse(
    JSON.parse(await readFile(join(directory, 'eval.json'), 'utf8')),
  );
  expect(config.interface).toStrictEqual({
    kind: 'cli',
    command: 'claude',
    readiness_args: ['--version'],
  });
});

test('--interface mcp-http --url keeps the MCP starter with that URL', async () => {
  await init('--interface', 'mcp-http', '--url', 'https://mcp.acme.test/mcp');
  const config = evaluationSetupConfigSchema.parse(
    JSON.parse(await readFile(join(directory, 'eval.json'), 'utf8')),
  );
  expect(config.interface).toStrictEqual({
    kind: 'mcp-http',
    server_name: 'your-mcp-server',
    url: 'https://mcp.acme.test/mcp',
  });
});

test('a bad option combination fails with SETUP_OPTIONS_INVALID and writes nothing', async () => {
  for (const args of [
    ['--interface', 'cli'],
    ['--interface', 'mcp-http', '--source', 'npm:semver@7.8.6'],
    ['--interface', 'grpc'],
    ['--interface', 'cli', '--source', 'npm:semver@^7'],
    ['--interface', 'mcp-http', '--command', 'semver'],
    ['--command', 'semver', '--config', 'other.json'],
  ]) {
    const { code, out } = await init(...args);
    expect({ code, error: out.error?.code }).toStrictEqual({
      code: 1,
      error: 'SETUP_OPTIONS_INVALID',
    });
  }
  await expect(readFile(join(directory, 'eval.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

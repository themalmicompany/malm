import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { createCli } from '../../apps/cli/src/cli.ts';
import { renderReferencePages } from '../../apps/cli/tooling/generate-reference.ts';

const build = () => {
  Object.defineProperty(globalThis, 'MALM_CLI_VERSION', { configurable: true, value: 'fixture' });
  return createCli('/unused-package-root');
};

test('server commands carry no stability label', async () => {
  const program = build();
  const server = program.commands.find((command) => command.name() === 'server');
  expect(server?.description()).toStrictEqual('Run a local Malm server on Docker/k3d');
  expect(program.helpInformation()).not.toMatch(/\[(?:experimental|beta)\]/u);
  const page = (await renderReferencePages()).find((entry) => entry.path.endsWith('/cli.mdx'));
  expect(page?.contents).not.toContain('**Stability:**');
});

test('server up help shows k3d and omits retired runtimes and options', async () => {
  const program = build();
  const server = program.commands.find((command) => command.name() === 'server');
  const up = server?.commands.find((command) => command.name() === 'up');
  const down = server?.commands.find((command) => command.name() === 'down');
  let help = '';
  up?.configureOutput({
    writeOut: (text) => {
      help += text;
    },
  });
  await expect(
    program.parseAsync(['server', 'up', '--help'], { from: 'user' }),
  ).rejects.toMatchObject({
    code: 'commander.helpDisplayed',
  });
  expect(help).toMatch(/--runtime <runtime>\s+Local runtime \(k3d\)/u);
  expect(help).not.toMatch(/k3s|existing\s+cluster|Helm chart/iu);
  for (const retired of ['--yes', '--kubeconfig', '--context', '--image-registry']) {
    expect(help).not.toContain(retired);
  }
  expect(down?.options.map((option) => option.long)).not.toContain('--force-forget');
});

test('the local server docs send existing clusters to the Helm chart', async () => {
  const page = await readFile('docs/site/reference/local-server.mdx', 'utf8');
  expect(page).toContain('Helm chart');
  expect(page).not.toMatch(/--runtime (?:k3s|existing)/u);
  expect(page).not.toContain('malm-api-forward');
  expect(page).not.toContain('eval:local');
});

test.each([
  ['up', '--yes'],
  ['up', '--kubeconfig', '/fixture'],
  ['up', '--context', 'fixture'],
  ['up', '--image-registry', 'fixture.invalid'],
  ['down', '--force-forget'],
])('server %s rejects the retired %s option', async (...args) => {
  await expect(build().parseAsync(['server', ...args], { from: 'user' })).rejects.toMatchObject({
    code: 'commander.unknownOption',
  });
});

test.each(['k3s', 'existing'])(
  'server up rejects runtime %s with Helm guidance',
  async (runtime) => {
    const result = await build()
      .parseAsync(['server', 'up', '--runtime', runtime], { from: 'user' })
      .catch((error: unknown) => error);
    expect(result).toHaveProperty('code', 'RUNTIME_UNSUPPORTED');
    expect(result).toHaveProperty('hint', expect.stringContaining('Helm chart'));
  },
);

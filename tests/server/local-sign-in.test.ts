import { beforeEach, expect, test, vi } from 'vitest';
import { createCli } from '../../apps/cli/src/cli.ts';
import { fixtureAdminApiKey, localApi } from '../../apps/cli/src/server/registry.fixture.ts';
import {
  readServerApiKey,
  serverApiKeyPath,
  writeServerApiKey,
} from '../../apps/cli/src/server/api-key-file.ts';
import { readFile, stat } from 'node:fs/promises';
import type * as Presentation from '../../apps/cli/src/presentation.ts';
import { seedState, useServerEnvironment } from './server.fixture.ts';

const boundary = vi.hoisted(() => ({ keychain: vi.fn(), print: vi.fn() }));
vi.mock('../../apps/cli/src/credentials/credentials.ts', () => ({
  readCredentialProfile: boundary.keychain,
  writeCredentialProfile: boundary.keychain,
  removeCredentialProfile: boundary.keychain,
  assertCredentialStoreUsable: boundary.keychain,
}));
vi.mock('../../apps/cli/src/presentation.ts', async (original) => ({
  ...(await original<typeof Presentation>()),
  printResult: boundary.print,
}));

useServerEnvironment();
beforeEach(() => {
  vi.stubGlobal('MALM_CLI_VERSION', 'fixture');
});

const malm = (...argv: string[]) =>
  createCli('/unused-package-root').parseAsync(['--json', ...argv], { from: 'user' });

test('login and logout on the local server use the key file, never the keychain', async () => {
  const { port } = await localApi(fixtureAdminApiKey);
  await seedState({ port });
  await writeServerApiKey(fixtureAdminApiKey);

  await malm('login');
  expect(boundary.print.mock.calls[0]?.[0]).toMatchObject({
    profile: 'local',
    actor: { kind: 'api-key', id: 'key_fixture' },
  });

  await malm('logout');
  expect(boundary.print.mock.calls[1]?.[0]).toStrictEqual({ profile: 'local', signed_out: true });
  expect(await readServerApiKey()).toBeUndefined();

  await expect(malm('login')).rejects.toMatchObject({
    code: 'CREDENTIAL_UNAVAILABLE',
    hint: 'Run malm server up to create a new one.',
  });

  // An environment key goes only to an origin named on purpose; it replaces the key file.
  vi.stubEnv('LOCAL_KEY', fixtureAdminApiKey);
  const origin = `http://127.0.0.1:${String(port)}`;
  await malm(
    '--api-origin',
    origin,
    '--allow-loopback-http',
    'login',
    '--api-key-env',
    'LOCAL_KEY',
  );
  expect(await readFile(serverApiKeyPath(), 'utf8')).toBe(`${fixtureAdminApiKey}\n`);
  expect((await stat(serverApiKeyPath())).mode & 0o777).toBe(0o600);
  expect(boundary.keychain).not.toHaveBeenCalled();
});

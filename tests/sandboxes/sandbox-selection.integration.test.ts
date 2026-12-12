import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID as uuid } from 'node:crypto';
import { afterAll, beforeEach, expect, test, vi } from 'vitest';
import { jsonObjectSchema, sandboxSettingsSchema } from '@malm/contracts';
import { createCli } from '../../apps/cli/src/cli.ts';
import { printError } from '../../apps/cli/src/presentation.ts';
import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import { fixture, headers, orgA, useSecretSuite } from '../secrets/secret-suite.fixture.ts';

useSecretSuite();

let home = '';

beforeEach(async () => {
  if (home) {
    await rm(home, { recursive: true, force: true });
  }
  home = await mkdtemp(join(tmpdir(), 'malm-sandboxes-cli-'));
  vi.stubEnv('MALM_HOME', home);
  vi.stubGlobal('MALM_CLI_VERSION', '0.0.0-test');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  if (home) {
    await rm(home, { recursive: true, force: true });
  }
});

const collect = (target: string[]) => (chunk: string | Uint8Array) => {
  target.push(String(chunk));
  return true;
};

/** Run the real CLI against the suite's local API as one organization. */
const malm = async (argv: string[], key = 'malm_synthetic-a') => {
  vi.stubEnv('MALM_API_KEY', key);
  const { origin } = fixture();
  const stdout: string[] = [];
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(collect(stdout));
  try {
    await createCli('/unused-package-root').parseAsync(
      ['--json', '--api-origin', origin, '--allow-loopback-http', ...argv],
      { from: 'user' },
    );
  } catch (error) {
    printError(error instanceof Error ? error : new Error('non-error failure'), 'json');
  } finally {
    out.mockRestore();
  }
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { cli: jsonObjectSchema.parse(JSON.parse(stdout.join(''))), exitCode };
};

const createSecret = async (org: string, name: string, use: 'trial' | 'model' | 'sandbox') => {
  const { origin } = fixture();
  const id = uuid();
  const response = await fetch(`${origin}/v1/orgs/${org}/secrets`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      id,
      name,
      use,
      auth: { type: 'static' },
      destinations: use === 'trial' ? ['https://api.example.com'] : [],
      value: 'synthetic-sandbox-provider-key',
    }),
  });
  expect(response.status).toBe(201);
  return id;
};

test.skipIf(!dbUrl)('a fresh organization lists a verified Kubernetes selection', async () => {
  const { cli, exitCode } = await malm(['sandboxes', 'list']);
  expect(cli).toMatchObject({
    ok: true,
    data: { selection: { provider: 'kubernetes', secret: null } },
  });
  const providers = sandboxSettingsSchema.parse(cli['data']).providers;
  expect(providers).toContainEqual({ provider: 'kubernetes', verified: true });
  expect(providers).toContainEqual({ provider: 'e2b', verified: false });
  expect(cli['next']).toContain('malm sandboxes use');
  expect(exitCode).toBeUndefined();
});

test.skipIf(!dbUrl)(
  'using a provider stores it with its sandbox secret, and Kubernetes clears it',
  async () => {
    await createSecret(orgA, 'e2b-sandbox', 'sandbox');
    const chosen = await malm(['sandboxes', 'use', 'e2b', '--secret', 'e2b-sandbox']);
    expect(chosen.cli).toMatchObject({
      ok: true,
      data: { selection: { provider: 'e2b', secret: 'e2b-sandbox' } },
    });
    expect(chosen.cli['next']).toContain('e2b');

    const back = await malm(['sandboxes', 'use', 'kubernetes']);
    expect(back.cli).toMatchObject({
      ok: true,
      data: { selection: { provider: 'kubernetes', secret: null } },
    });
  },
);

test.skipIf(!dbUrl)(
  'a secret that is not a sandbox secret is rejected with its own code',
  async () => {
    const before = await malm(['sandboxes', 'list']);
    await createSecret(orgA, 'trial-only', 'trial');
    const { cli } = await malm(['sandboxes', 'use', 'modal', '--secret', 'trial-only']);
    expect(cli['error']).toMatchObject({ code: 'SANDBOX_SECRET_USE_INVALID' });
    const after = await malm(['sandboxes', 'list']);
    expect(after.cli['data']).toStrictEqual(before.cli['data']);
  },
);

test.skipIf(!dbUrl)('a provider without --secret is refused by the local API', async () => {
  const { cli } = await malm(['sandboxes', 'use', 'e2b']);
  expect(cli['error']).toMatchObject({ code: 'SANDBOX_SECRET_REQUIRED' });
});

test.skipIf(!dbUrl)('Kubernetes with --secret is refused by the local API', async () => {
  const { cli } = await malm(['sandboxes', 'use', 'kubernetes', '--secret', 'e2b-sandbox']);
  expect(cli['error']).toMatchObject({ code: 'SANDBOX_SECRET_UNEXPECTED' });
});

test.skipIf(!dbUrl)('an unknown provider is refused by the local API', async () => {
  const { cli } = await malm(['sandboxes', 'use', 'not-a-provider']);
  expect(cli['error']).toMatchObject({ code: 'SANDBOX_PROVIDER_UNKNOWN' });
});

test.skipIf(!dbUrl)('a disabled secret cannot be chosen', async () => {
  const secretId = await createSecret(orgA, 'e2b-disabled', 'sandbox');
  const { origin } = fixture();
  const deleted = await fetch(`${origin}/v1/orgs/${orgA}/secrets/${secretId}`, {
    method: 'DELETE',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ expected_revision: 1 }),
  });
  expect(deleted.status).toBe(200);
  const { cli } = await malm(['sandboxes', 'use', 'e2b', '--secret', 'e2b-disabled']);
  expect(cli['error']).toMatchObject({ code: 'SANDBOX_SECRET_DISABLED' });
});

test.skipIf(!dbUrl)('another organization cannot choose a secret by name', async () => {
  await createSecret(orgA, 'e2b-org-a', 'sandbox');
  await malm(['sandboxes', 'use', 'e2b', '--secret', 'e2b-org-a']);
  const other = await malm(
    ['sandboxes', 'use', 'e2b', '--secret', 'e2b-org-a'],
    'malm_synthetic-b',
  );
  expect(other.cli['error']).toMatchObject({ code: 'SECRET_NOT_FOUND' });
  const listed = await malm(['sandboxes', 'list'], 'malm_synthetic-b');
  expect(listed.cli).toMatchObject({
    data: { selection: { provider: 'kubernetes', secret: null } },
  });
});

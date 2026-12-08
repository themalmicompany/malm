import { afterEach, beforeEach, expect, vi, type Mock } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Client from './client.ts';
import { parseJson } from '@malm/contracts';
import type { CliError } from '../errors.ts';

export const boundary: {
  identity: Mock<typeof Client.readIdentity>;
  credential: Mock<(name: string) => Promise<unknown>>;
  save: Mock<(name: string, value: string) => Promise<void>>;
  probe: Mock<() => Promise<void>>;
  remove: Mock<(name: string) => Promise<boolean>>;
  builtIn: Mock;
  refresh: Mock;
  revoke: Mock;
} = {
  identity: vi.fn<typeof Client.readIdentity>(),
  credential: vi.fn<(name: string) => Promise<unknown>>(),
  save: vi.fn<(name: string, value: string) => Promise<void>>(),
  probe: vi.fn<() => Promise<void>>(),
  remove: vi.fn<(name: string) => Promise<boolean>>(),
  builtIn: vi.fn(),
  refresh: vi.fn(),
  revoke: vi.fn(),
};
export let home: string;
export const id = '20000000-0000-4000-8000-000000000001';
export const identity: Awaited<ReturnType<typeof Client.readIdentity>> = {
  actor: { kind: 'api-key', id: 'fixture' },
  organization: { id, name: 'Fixture', status: 'active' },
};
export const userIdentity: Awaited<ReturnType<typeof Client.readIdentity>> = {
  actor: { kind: 'user', id: 'user_fixture' },
  email: 'found231b@example.test',
  role: 'org:member',
  organization: { id, name: 'Fixture', status: 'active' },
};
export const builtInOrigin = 'https://built-in.invalid';
export const builtInOptions = {
  apiOrigin: builtInOrigin,
  profile: 'built-in',
  org: id,
  allowLoopbackHttp: false,
};
export const builtInProfile = (expiresInMs: number) => ({
  schema_version: 3,
  origin: builtInOrigin,
  organization_id: id,
  access_token: 'mcli_at_fixture',
  refresh_token: 'mcli_rt_fixture',
  access_expires_at: new Date(Date.now() + expiresInMs).toISOString(),
});
export const rotatedPair = {
  access_token: 'mcli_at_rotated',
  refresh_token: 'mcli_rt_rotated',
  access_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
};
/** The credential-store entry name the CLI derives for the fixture origin and profile. */
export const profileName = () =>
  `account:${createHash('sha256').update(builtInOrigin).digest('hex')}:${builtInOptions.profile}`;
export const errorFields = ({ code, message, hint, details }: CliError) => ({
  code,
  message,
  hint,
  details,
});
export const builtInArgv = [
  'malm',
  '--api-origin',
  builtInOrigin,
  '--profile',
  'built-in',
  '--org',
  id,
];
/**
 * A loopback API that accepts only unspent CLI access tokens, answering 401
 * ORG_CLI_TOKEN_INVALID like the server does once a token's hour is over.
 */
export const withTokenServer = async (
  spent: Set<string>,
  work: (origin: string, seen: string[]) => Promise<void>,
) => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const token = (request.headers.authorization ?? '').replace(/^Bearer /u, '');
    seen.push(`${request.url ?? ''} ${token}`);
    response.setHeader('Content-Type', 'application/json');
    if (spent.has(token)) {
      response.writeHead(401);
      response.end(
        JSON.stringify({
          error: {
            code: 'ORG_CLI_TOKEN_INVALID',
            message: 'Invalid CLI login token.',
            retryable: false,
            request_id: 'fixture-request',
            hint: 'Sign in again.',
          },
        }),
      );
      return;
    }
    response.writeHead(200);
    response.end(JSON.stringify(userIdentity));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    expect.assert(address && typeof address !== 'string');
    await work(`http://127.0.0.1:${String(address.port)}`, seen);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
};
/** Serve the stored v3 profile for `origin` and keep whatever the CLI saves. */
export const storeLoopbackProfile = (origin: string, accessToken = 'mcli_at_fixture') => {
  let stored = JSON.stringify({
    ...builtInProfile(3_600_000),
    origin,
    access_token: accessToken,
  });
  boundary.credential.mockImplementation(() =>
    Promise.resolve({ status: 'available', value: stored }),
  );
  boundary.save.mockImplementation((_name: string, value: string) => {
    stored = value;
    return Promise.resolve();
  });
  return (): unknown => parseJson(stored);
};
export const loopbackOptions = (origin: string) => ({
  ...builtInOptions,
  apiOrigin: origin,
  allowLoopbackHttp: true,
});
/** Registers the per-test mock reset and temporary MALM_HOME every account test file needs. */
export const useAccountBoundary = () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Implementations set by one test must not carry into the next.
    for (const mock of [
      boundary.probe,
      boundary.save,
      boundary.remove,
      boundary.refresh,
      boundary.revoke,
    ]) {
      mock.mockReset();
    }
    vi.stubEnv('MALM_API_KEY', 'fixture-only-key');
    vi.stubEnv('MALM_API_ORIGIN', undefined);
    home = await mkdtemp(join(tmpdir(), 'malm-found231b-profile-'));
    vi.stubEnv('MALM_HOME', home);
    boundary.identity.mockResolvedValue(identity);
    boundary.builtIn.mockResolvedValue(undefined);
    boundary.credential.mockResolvedValue({ status: 'missing' });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
};

import { openDatabase } from './database/connection.ts';
import type { Transaction } from './database/connection.ts';
import {
  ApiError,
  apiErrorResponseSchema,
  cliVersionUnsupportedCode,
  type ActorPrincipal,
  type Organization,
} from '@malm/contracts';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildServers } from './server.ts';
import { inOrganization } from './database/client.ts';
import { connectionCipher } from './connections/encryption.ts';
import { unusedBuiltIn } from './auth/built-in/unused.fixture.ts';
import { tenantClient } from './database/tenant-client.fixture.ts';

vi.mock('./database/client.ts', () => ({
  checkRuntimeRole: vi.fn(),
  inOrganization: vi.fn(),
}));

type MeVerify = (secret: string) => Promise<ActorPrincipal>;
const organization: Organization = {
  id: '20000000-0000-4000-8000-000000000001',
  status: 'active',
};

const servers = async (
  config: {
    minimumCliVersion?: string;
    verifyBuiltInApiKey?: MeVerify;
    builtInCli?: {
      verify: (token: string) => Promise<ActorPrincipal & { oauth_role: string }>;
      userIdentity: (userId: string) => Promise<{ email?: string }>;
      requireAdmin: (organizationId: string, userId: string) => Promise<void>;
    };
    connections?: ReturnType<typeof connectionCipher>;
    connectionRedirectUri?: string;
    builtInAuth?: { handler: (request: Request) => Promise<Response> };
  } = {},
) => {
  vi.mocked(inOrganization).mockImplementation(
    (
      _pool: unknown,
      _principal: unknown,
      work: (client: Transaction, org: Organization) => Promise<unknown>,
    ) => work(tenantClient(), organization),
  );
  const pool = openDatabase('postgresql://unused:unused@127.0.0.1:1/unused');
  const connect = vi.spyOn(pool.$client, 'connect');
  const app = await buildServers({
    ...unusedBuiltIn,
    pool,
    ...(config.verifyBuiltInApiKey ? { verifyBuiltInApiKey: config.verifyBuiltInApiKey } : {}),
    ...(config.minimumCliVersion ? { minimumCliVersion: config.minimumCliVersion } : {}),
    ...(config.builtInCli ? { builtInCli: config.builtInCli } : {}),
    ...(config.connections ? { connections: config.connections } : {}),
    ...(config.connectionRedirectUri
      ? { connectionRedirectUri: config.connectionRedirectUri }
      : {}),
    ...(config.builtInAuth ? { builtInAuth: config.builtInAuth } : {}),
  });
  onTestFinished(async () => {
    await Promise.all([app.publicApi.close(), app.privateApi.close()]);
    await app.telemetry.shutdown();
    await pool.$client.end();
    expect(connect).not.toHaveBeenCalled();
  });
  return app;
};

test('the private listener never trusts forwarded client identity', async () => {
  const { privateApi } = await servers();
  privateApi.get('/test-peer', { config: { access: 'internal' } }, (request) => ({
    ip: request.ip,
    hostname: request.hostname,
    protocol: request.protocol,
  }));
  const response = await privateApi.inject({
    url: '/test-peer',
    remoteAddress: '172.30.254.2',
    headers: {
      host: 'private.example.test',
      'x-forwarded-for': '203.0.113.1',
      'x-forwarded-host': 'spoofed.example.test',
      'x-forwarded-proto': 'https',
    },
  });
  expect(response.json()).toStrictEqual({
    ip: '172.30.254.2',
    hostname: 'private.example.test',
    protocol: 'http',
  });
});

test('repeated requests still require valid credentials', async () => {
  const verifyBuiltInApiKey = vi.fn<MeVerify>(() =>
    Promise.resolve({
      actor: { kind: 'api-key', id: 'key_fixture' },
      org_id: organization.id,
    }),
  );
  const { publicApi } = await servers({ verifyBuiltInApiKey });
  const responses = [];
  for (const key of ['malm_first-key', 'malm_second-key']) {
    const response = await publicApi.inject({
      url: '/v1/me',
      remoteAddress: '172.30.254.2',
      headers: { 'x-forwarded-for': '203.0.113.1', authorization: `Bearer ${key}` },
    });
    responses.push(response.statusCode);
  }
  expect({ statuses: responses, verification: verifyBuiltInApiKey.mock.calls }).toStrictEqual({
    statuses: [200, 200],
    verification: [['malm_first-key'], ['malm_second-key']],
  });
});

test('the built-in auth route is absent when auth is not configured', async () => {
  const { publicApi } = await servers();
  const response = await publicApi.inject({ url: '/api/auth/sign-up/email' });
  expect({ status: response.statusCode }).toStrictEqual({ status: 404 });
});

test('the built-in auth route forwards the socket address and drops spoofed proxy headers', async () => {
  let seen: Headers | undefined;
  const { publicApi } = await servers({
    builtInAuth: {
      handler: (request) => {
        seen = request.headers;
        return Promise.resolve(new Response('{}'));
      },
    },
  });
  const response = await publicApi.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: '203.0.113.9',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': '198.51.100.7',
      'x-real-ip': '198.51.100.8',
    },
    payload: {},
  });
  expect(response.statusCode).toBe(200);
  expect(seen?.get('x-forwarded-for')).toBe('203.0.113.9');
  expect(seen?.get('x-real-ip')).toBeNull();
});

test('the built-in auth route rejects a body over its limit', async () => {
  const { publicApi } = await servers({
    builtInAuth: { handler: () => Promise.resolve(new Response('{}')) },
  });
  const response = await publicApi.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ padding: 'a'.repeat(64 * 1024) }),
  });
  expect(response.statusCode).toBe(413);
});

test('a JSON body over 1 MiB is refused before it is parsed', async () => {
  const verifyBuiltInApiKey = vi.fn<MeVerify>(() =>
    Promise.resolve({
      actor: { kind: 'api-key', id: 'key_builtin' },
      org_id: organization.id,
    }),
  );
  const { publicApi } = await servers({ verifyBuiltInApiKey });
  const response = await publicApi.inject({
    method: 'POST',
    url: `/v1/orgs/${organization.id}/connections`,
    headers: { 'content-type': 'application/json', authorization: 'Bearer malm_fixture' },
    payload: JSON.stringify({ padding: 'a'.repeat(2 * 1024 ** 2) }),
  });
  expect({
    status: response.statusCode,
    code: response.json<{ error: { code: string } }>().error.code,
  }).toStrictEqual({
    status: 413,
    code: 'PAYLOAD_TOO_LARGE',
  });
});

test('a non-malm_ bearer is refused', async () => {
  const { publicApi } = await servers();
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer sk_fixture' },
  });
  expect({ status: response.statusCode, body: response.json<unknown>() }).toStrictEqual({
    status: 401,
    body: {
      error: {
        code: 'ORG_AUTH_REQUIRED',
        hint: 'Select a valid organization API key and verify the selected API origin.',
        message: 'This API accepts only malm_ organization API keys.',
        request_id: 'req-1',
        retryable: false,
      },
    },
  });
});

test('a malm_ bearer goes to the built-in verifier', async () => {
  const verifyBuiltInApiKey = vi.fn<MeVerify>(() =>
    Promise.resolve({
      actor: { kind: 'api-key', id: 'key_builtin' },
      org_id: organization.id,
    }),
  );
  const { publicApi } = await servers({ verifyBuiltInApiKey });

  const builtIn = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer malm_fixture' },
  });
  expect({ status: builtIn.statusCode, body: builtIn.json<unknown>() }).toStrictEqual({
    status: 200,
    body: { actor: { kind: 'api-key', id: 'key_builtin' }, organization },
  });
  expect(verifyBuiltInApiKey.mock.calls).toStrictEqual([['malm_fixture']]);
});

const builtInCliFixture = () => ({
  verify: vi.fn<(token: string) => Promise<ActorPrincipal & { oauth_role: string }>>(() =>
    Promise.resolve({
      actor: { kind: 'user', id: 'built-in-user' },
      org_id: organization.id,
      oauth_role: 'org:admin',
    }),
  ),
  userIdentity: vi.fn<(userId: string) => Promise<{ email?: string }>>(() =>
    Promise.resolve({ email: 'builtin@example.com' }),
  ),
  requireAdmin: vi.fn<(organizationId: string, userId: string) => Promise<void>>(() =>
    Promise.resolve(),
  ),
});

test('whoami omits identity details unless the client opts in', async () => {
  const userIdentity = vi.fn(() => Promise.resolve({ email: 'duc@example.com' }));
  const builtInCli = builtInCliFixture();
  builtInCli.userIdentity = userIdentity;
  const { publicApi } = await servers({ builtInCli });
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer mcli_at_fixture', 'malm-credential-type': 'oauth' },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({
    actor: { kind: 'user', id: 'built-in-user' },
    organization,
  });
  expect(userIdentity.mock.calls).toStrictEqual([]);
});

test('whoami reports the signed-in user, primary email and organization role when opted in', async () => {
  const builtInCli = builtInCliFixture();
  const { publicApi } = await servers({ builtInCli });
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: {
      authorization: 'Bearer mcli_at_fixture',
      'malm-credential-type': 'oauth',
      'malm-identity-details': '1',
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({
    actor: { kind: 'user', id: 'built-in-user' },
    organization,
    role: 'org:admin',
    email: 'builtin@example.com',
  });
  expect(builtInCli.userIdentity.mock.calls).toStrictEqual([['built-in-user']]);
});

test('whoami still succeeds without an email when the user lookup fails', async () => {
  const builtInCli = builtInCliFixture();
  builtInCli.userIdentity = vi.fn(() => Promise.reject(new Error('unavailable')));
  const { publicApi } = await servers({ builtInCli });
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: {
      authorization: 'Bearer mcli_at_fixture',
      'malm-credential-type': 'oauth',
      'malm-identity-details': '1',
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({
    actor: { kind: 'user', id: 'built-in-user' },
    organization,
    role: 'org:admin',
  });
});

test('whoami keeps the API key response shape and never looks up a user', async () => {
  const verifyBuiltInApiKey = vi.fn<MeVerify>(() =>
    Promise.resolve({
      actor: { kind: 'api-key', id: 'key_fixture' },
      org_id: organization.id,
    }),
  );
  const builtInCli = builtInCliFixture();
  const { publicApi } = await servers({ verifyBuiltInApiKey, builtInCli });
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer malm_fixture', 'malm-identity-details': '1' },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toStrictEqual({
    actor: { kind: 'api-key', id: 'key_fixture' },
    organization,
  });
  expect(builtInCli.userIdentity.mock.calls).toStrictEqual([]);
});

test('a built-in CLI token is verified by the built-in service', async () => {
  const builtInCli = builtInCliFixture();
  const { publicApi } = await servers({ builtInCli });

  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer mcli_at_fixture', 'malm-credential-type': 'oauth' },
  });
  expect({ status: response.statusCode, body: response.json<unknown>() }).toStrictEqual({
    status: 200,
    body: { actor: { kind: 'user', id: 'built-in-user' }, organization },
  });
  expect(builtInCli.verify.mock.calls).toStrictEqual([['mcli_at_fixture']]);
});

test('a non-built-in OAuth token is refused', async () => {
  const builtInCli = builtInCliFixture();
  const { publicApi } = await servers({ builtInCli });

  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer other-token', 'malm-credential-type': 'oauth' },
  });
  expect({
    status: response.statusCode,
    message: response.json<{ error: { message: string } }>().error.message,
  }).toStrictEqual({ status: 401, message: 'OAuth login is unavailable for this API.' });
});

test('a built-in CLI credential outside the OAuth access path never reaches a verifier', async () => {
  const builtInCli = builtInCliFixture();
  const { publicApi } = await servers({ builtInCli });

  // A client that uses an access token as an API key, and a refresh token sent as
  // an OAuth request, are both refused locally.
  for (const headers of [
    { authorization: 'Bearer mcli_at_fixture' },
    { authorization: 'Bearer mcli_rt_fixture', 'malm-credential-type': 'oauth' },
  ]) {
    const response = await publicApi.inject({ url: '/v1/me', headers });
    const { request_id: responseRequestId, ...error } = apiErrorResponseSchema.parse(
      response.json(),
    ).error;
    expect(responseRequestId).toStrictEqual(expect.any(String));
    expect({ status: response.statusCode, error }).toStrictEqual({
      status: 401,
      error: {
        code: 'ORG_AUTH_REQUIRED',
        hint: 'Select a valid organization API key and verify the selected API origin.',
        message: 'This API does not accept built-in CLI login tokens.',
        retryable: false,
      },
    });
  }
  expect(builtInCli.verify.mock.calls).toStrictEqual([]);
});

test('the connection callback re-checks admin with the built-in verifier', async () => {
  const cipher = connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });
  const builtInCli = builtInCliFixture();
  builtInCli.requireAdmin.mockImplementation(() =>
    Promise.reject(new ApiError(403, 'ORG_ADMIN_REQUIRED', 'Membership changed.')),
  );
  const { publicApi } = await servers({
    builtInCli,
    connections: cipher,
    connectionRedirectUri: 'https://api.example.com/v1/connections/oauth/callback',
  });
  const state = Buffer.from(
    JSON.stringify(
      cipher.encrypt(
        JSON.stringify({
          org_id: organization.id,
          built_in_user_id: 'built-in-user',
          id: '90000000-0000-4000-8000-000000000001',
          revision: 1,
          nonce: 'fixture',
          expires_at: Date.now() + 60_000,
        }),
        'oauth',
        'callback',
        1,
      ),
    ),
  ).toString('base64url');

  const response = await publicApi.inject({
    url: `/v1/connections/oauth/callback?state=${state}&code=fixture`,
  });
  expect({ status: response.statusCode }).toStrictEqual({ status: 400 });
  expect(builtInCli.requireAdmin.mock.calls).toStrictEqual([[organization.id, 'built-in-user']]);
});

const cliVersionVerify = () =>
  vi.fn<MeVerify>(() =>
    Promise.resolve({
      actor: { kind: 'api-key', id: 'key_fixture' },
      org_id: organization.id,
    }),
  );

test('an older CLI gets 426 with the full contract error body', async () => {
  const { publicApi } = await servers({
    minimumCliVersion: '0.4.0',
    verifyBuiltInApiKey: cliVersionVerify(),
  });
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer malm_fixture-key', 'malm-cli-version': '0.3.9' },
  });

  expect(response.statusCode).toBe(426);
  const { request_id: responseRequestId, ...error } = apiErrorResponseSchema.parse(
    response.json(),
  ).error;
  expect(responseRequestId).toStrictEqual(expect.any(String));
  expect(error).toStrictEqual({
    code: cliVersionUnsupportedCode,
    message: 'The Malm CLI 0.3.9 is older than the minimum supported version 0.4.0.',
    retryable: false,
    hint: 'Install Malm CLI 0.4.0 or later.',
    details: { cli_version: '0.3.9', minimum_cli_version: '0.4.0' },
  });
});

test.each(['0.4.0', '0.10.0'])('an equal or newer CLI version %s passes', async (version) => {
  const { publicApi } = await servers({
    minimumCliVersion: '0.4.0',
    verifyBuiltInApiKey: cliVersionVerify(),
  });
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer malm_fixture-key', 'malm-cli-version': version },
  });

  expect(response.statusCode).toBe(200);
});

test.each([undefined, '0.4', '0.4.0-beta.1', '04.0.0', 'newest'])(
  'a missing or malformed CLI version %s passes the check',
  async (version) => {
    const { publicApi } = await servers({
      minimumCliVersion: '0.4.0',
      verifyBuiltInApiKey: cliVersionVerify(),
    });
    const response = await publicApi.inject({
      url: '/v1/me',
      headers: {
        authorization: 'Bearer malm_fixture-key',
        ...(version === undefined ? {} : { 'malm-cli-version': version }),
      },
    });

    expect(response.statusCode).toBe(200);
  },
);

test('an unset minimum CLI version never checks the header', async () => {
  const { publicApi } = await servers({ verifyBuiltInApiKey: cliVersionVerify() });
  const response = await publicApi.inject({
    url: '/v1/me',
    headers: { authorization: 'Bearer malm_fixture-key', 'malm-cli-version': '0.0.1' },
  });

  expect(response.statusCode).toBe(200);
});

test('exempt routes stay reachable for an older CLI', async () => {
  const { publicApi } = await servers({
    minimumCliVersion: '0.4.0',
    connectionRedirectUri: 'https://api.example.com/v1/connections/oauth/callback',
    builtInAuth: { handler: () => Promise.resolve(new Response('{}')) },
  });
  const headers = { 'malm-cli-version': '0.3.9' };
  const publicRoute = await publicApi.inject({ url: '/v1/public/oauth-client', headers });
  const authRoute = await publicApi.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    headers,
    payload: {},
  });

  expect([publicRoute.statusCode, authRoute.statusCode]).toStrictEqual([200, 200]);
});

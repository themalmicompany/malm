import { expect, test } from 'vitest';
import { connectionAuthSchema } from '@malm/contracts';
import { bearerChallenge, discoverConnectionOAuth } from './oauth-discovery.ts';
import type { publicOAuthRequest } from './oauth.ts';

const resource = 'https://mcp.example.com/mcp',
  issuer = 'https://login.example.com/tenant';
const callback = 'https://api.example.com/v1/connections/oauth/callback';
const configuration = () => {
  const auth = connectionAuthSchema.parse({ type: 'oauth2', flow: 'authorization_code', resource });
  expect.assert(auth.type === 'oauth2');
  return auth;
};

test('Bearer challenge handles quoted commas, escaped quotes and other schemes without confusing scopes', () => {
  expect(
    bearerChallenge(
      String.raw`Basic realm="other, realm", Bearer resource_metadata="https://mcp.example.com/meta", scope="read write", realm="a\"b"`,
    ),
  ).toStrictEqual({
    resource_metadata: 'https://mcp.example.com/meta',
    scope: 'read write',
    realm: 'a"b',
  });
  for (const header of [
    'Bearer scope="unterminated',
    'Bearer scope="a", scope="b"',
    'Bearer scope="a", Bearer scope="b"',
  ]) {
    expect(() => bearerChallenge(header)).toThrow();
  }
  expect(bearerChallenge(null)).toStrictEqual({});
  expect(bearerChallenge('Bearer realm=example, scope = "read"')).toStrictEqual({
    realm: 'example',
    scope: 'read',
  });
});

test.each([
  'metadata-document',
  'registration',
  'confidential-registration',
  'root-fallback',
] as const)('MCP discovery and %s bind resource, issuer, client and scopes', async (mode) => {
  const calls: string[] = [];
  const registration = mode.endsWith('registration');
  const request: typeof publicOAuthRequest = async (url, options) => {
    await Promise.resolve();
    calls.push(url);
    if (url === resource) {
      return new Response(null, {
        status: 401,
        headers:
          mode === 'root-fallback'
            ? {}
            : {
                'www-authenticate':
                  'Bearer resource_metadata="https://mcp.example.com/meta", scope="read"',
              },
      });
    }
    if (url.endsWith('/oauth-protected-resource/mcp')) {
      return new Response(null, { status: 404 });
    }
    if (url === 'https://mcp.example.com/meta' || url.endsWith('/oauth-protected-resource')) {
      return Response.json({
        resource,
        authorization_servers: [issuer],
        scopes_supported: ['fallback'],
      });
    }
    if (url.endsWith('/register')) {
      expect(options.method).toBe('POST');
      expect(JSON.parse(String(options.body))).toStrictEqual({
        client_name: 'Malm',
        redirect_uris: [callback],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        application_type: 'web',
      });
      return Response.json(
        mode === 'confidential-registration'
          ? {
              client_id: 'registered-client',
              client_secret: 'synthetic-client-secret',
              client_secret_expires_at: 0,
            }
          : { client_id: 'registered-client', token_endpoint_auth_method: 'none' },
        { status: 201 },
      );
    }
    return Response.json({
      issuer,
      authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token',
      registration_endpoint: issuer + '/register',
      client_id_metadata_document_supported: !registration,
    });
  };
  const result = await discoverConnectionOAuth(configuration(), request, callback);
  expect(result).toStrictEqual({
    issuer,
    client_auth: mode === 'confidential-registration' ? 'client_secret_basic' : 'none',
    ...(mode === 'confidential-registration' ? { client_secret: 'synthetic-client-secret' } : {}),
    client_id: registration
      ? 'registered-client'
      : 'https://api.example.com/v1/public/oauth-client',
    scopes: [mode === 'root-fallback' ? 'fallback' : 'read'],
    metadata: {
      issuer,
      authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token',
      registration_endpoint: issuer + '/register',
      client_id_metadata_document_supported: !registration,
    },
  });
  expect(calls).toContain(
    'https://login.example.com/.well-known/oauth-authorization-server/tenant',
  );
  expect(calls.includes(issuer + '/register')).toBe(registration);
});

test('OIDC fallback preserves an explicitly registered client and scopes', async () => {
  const calls: string[] = [];
  const request: typeof publicOAuthRequest = (url) => {
    calls.push(url);
    return Promise.resolve(
      url === issuer + '/.well-known/openid-configuration'
        ? Response.json({ issuer, token_endpoint: issuer + '/token' })
        : new Response(null, { status: 404 }),
    );
  };
  const result = await discoverConnectionOAuth(
    { ...configuration(), issuer, client_id: 'existing-client', scopes: ['explicit'] },
    request,
    callback,
  );
  expect(result.client_id).toBe('existing-client');
  expect(result.scopes).toStrictEqual(['explicit']);
  expect(calls).toStrictEqual([
    'https://login.example.com/.well-known/oauth-authorization-server/tenant',
    'https://login.example.com/.well-known/openid-configuration/tenant',
    issuer + '/.well-known/openid-configuration',
  ]);
});

test.each(['wrong-resource', 'multiple-issuers', 'wrong-issuer', 'registration-required'])(
  'automatic setup refuses %s without token requests',
  async (mode) => {
    const calls: string[] = [];
    const request: typeof publicOAuthRequest = (url) => {
      calls.push(url);
      if (url === resource) {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      if (url.includes('oauth-protected-resource')) {
        return Promise.resolve(
          Response.json({
            resource: mode === 'wrong-resource' ? 'https://wrong.example.com' : resource,
            authorization_servers:
              mode === 'multiple-issuers' ? [issuer, 'https://other.example.com'] : [issuer],
          }),
        );
      }
      return Promise.resolve(
        Response.json({ issuer: mode === 'wrong-issuer' ? 'https://wrong.example.com' : issuer }),
      );
    };
    await expect(discoverConnectionOAuth(configuration(), request, callback)).rejects.toThrow();
    expect(calls.some((url) => url.endsWith('/token'))).toBe(false);
  },
);

test('automatic clients require browser consent and explicit client IDs remain bound to an issuer', () => {
  for (const change of [
    { client_id: 'existing' },
    { flow: 'device_code' },
    { client_auth: 'client_secret_post' },
    { resource: undefined },
  ]) {
    expect(connectionAuthSchema.safeParse({ ...configuration(), ...change }).success).toBe(false);
  }
});

test('a loopback http redirect registers a native client instead of a metadata-document client', async () => {
  const loopback = 'http://127.0.0.1:3100/v1/connections/oauth/callback';
  const request: typeof publicOAuthRequest = async (url, options) => {
    await Promise.resolve();
    if (url === resource) {
      return new Response(null, { status: 401 });
    }
    if (url.includes('oauth-protected-resource')) {
      return Response.json({ resource, authorization_servers: [issuer] });
    }
    if (url.endsWith('/register')) {
      expect(JSON.parse(String(options.body))).toMatchObject({
        redirect_uris: [loopback],
        application_type: 'native',
      });
      return Response.json(
        { client_id: 'registered-client', token_endpoint_auth_method: 'none' },
        { status: 201 },
      );
    }
    return Response.json({
      issuer,
      authorization_endpoint: issuer + '/authorize',
      token_endpoint: issuer + '/token',
      registration_endpoint: issuer + '/register',
      client_id_metadata_document_supported: true,
    });
  };
  const result = await discoverConnectionOAuth(configuration(), request, loopback);
  expect(result.client_id).toBe('registered-client');
});

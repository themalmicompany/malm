import { credentialsPayloadSchema } from '../../apps/api/src/secrets/secrets.schema.ts';
import { expect, test } from 'vitest';
import { eq } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { secretCreateSchema } from '@malm/contracts';
import { secrets } from '../../apps/api/src/evals/database/tables/secrets.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import type { publicOAuthRequest } from '../../apps/api/src/secrets/oauth.ts';
import { secretOAuth } from '../../apps/api/src/secrets/oauth.ts';
import { createSecret, readSecret } from '../../apps/api/src/secrets/service.ts';

import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useSecretSuite,
  orgA,
  orgB,
  destinations,
  cipher,
  tenantFor,
  fixture,
} from './secret-suite.fixture.ts';

useSecretSuite();

test.skipIf(!dbUrl)(
  'OAuth PKCE, device and client grants, refresh history and expiry use the same encrypted secret',
  async () => {
    const { runtime } = fixture();
    const principal = { actor: { kind: 'api-key' as const, id: 'synthetic-a' }, org_id: orgA };
    const issuer = 'https://issuer.example.com';
    const callback = 'https://api.example.com/v1/secrets/oauth/callback';
    const requests: { url: string; body: URLSearchParams }[] = [];
    let grant = 0,
      devicePending = true;
    const request: typeof publicOAuthRequest = async (url, options) => {
      await Promise.resolve();
      const body = new URLSearchParams(options.body ?? undefined);
      requests.push({ url, body });
      if (options.method === 'GET') {
        return Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          device_authorization_endpoint: issuer + '/device',
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url.endsWith('/device')) {
        return Response.json({
          device_code: 'synthetic-device-secret',
          user_code: 'DISPLAY-CODE',
          verification_uri: issuer + '/activate',
          expires_in: 600,
          interval: 1,
        });
      }
      if (
        body.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code' &&
        devicePending
      ) {
        return Response.json({ error: 'slow_down' }, { status: 400 });
      }
      return Response.json({
        access_token: `synthetic-access-${String(++grant)}`,
        token_type: 'Bearer',
        refresh_token: 'synthetic-refresh-secret',
        expires_in: 3600,
      });
    };
    const service = secretOAuth(cipher, callback, request);
    const write = tenantFor(runtime, principal);
    for (const flow of ['authorization_code', 'device_code', 'client_credentials'] as const) {
      const input = secretCreateSchema.parse({
        id: uuid(),
        name: 'oauth-' + flow.replaceAll('_', '-'),
        use: 'trial',
        destinations,
        auth: {
          type: 'oauth2',
          issuer,
          client_id: 'public-client',
          flow,
          resource: 'https://api.example.com/mcp',
          scopes: ['read'],
          ...(flow === 'client_credentials' ? { client_auth: 'client_secret_post' } : {}),
        },
        credentials:
          flow === 'client_credentials' ? { client_secret: 'synthetic-client-secret' } : {},
      });
      const secretId = input.id;
      expect.assert(secretId);
      await inOrganization(
        runtime,
        principal,
        (tx) => createSecret(tx, { orgId: orgA, input, cipher }),
        true,
      );
      const start = await service.start(
        write,
        await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
      );
      if (flow === 'authorization_code') {
        expect.assert('authorization_url' in start);
        const authorization = new URL(start.authorization_url);
        expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authorization.searchParams.get('resource')).toBe('https://api.example.com/mcp');
        const state = authorization.searchParams.get('state');
        expect.assert(state);
        expect(service.decodeState(state)).toMatchObject({
          org_id: orgA,
          id: secretId,
          revision: 1,
        });
        expect(() => service.decodeState(state.slice(0, -6) + 'broken')).toThrow();
        await expect(
          service.complete(
            write,
            await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
            new URLSearchParams({ state: 'wrong-state', code: 'code' }),
          ),
        ).rejects.toThrow();
        await service.complete(
          write,
          await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
          new URLSearchParams({ state, code: 'synthetic-code' }),
        );
        expect(requests.at(-1)?.body.get('code_verifier')).toBeTruthy();
        await expect(
          service.complete(
            write,
            await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
            new URLSearchParams({ state, code: 'synthetic-code' }),
          ),
        ).rejects.toMatchObject({ code: 'SECRET_CONSENT_EXPIRED' });
      } else if (flow === 'device_code') {
        expect(start).toMatchObject({
          status: 'pending',
          verification_uri: issuer + '/activate',
          user_code: 'DISPLAY-CODE',
        });
        const beforePoll = requests.length;
        expect(
          await service.complete(
            write,
            await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
          ),
        ).toStrictEqual({ status: 'pending', interval_seconds: 1 });
        expect(requests.length).toBe(beforePoll);

        await inOrganization(
          runtime,
          principal,
          async (tx) => {
            const row = await readSecret(tx, orgA, secretId),
              payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(row)));
            expect.assert(payload.oauth?.session);
            payload.oauth.session.next_poll_at = 0;
            await tx
              .update(secrets)
              .set(
                cipher.encrypt(JSON.stringify(payload), {
                  org_id: orgA,
                  id: secretId,
                  revision: 1,
                }),
              )
              .where(eq(secrets.id, secretId));
          },
          true,
        );
        expect(
          await service.complete(
            write,
            await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
          ),
        ).toStrictEqual({ status: 'pending', interval_seconds: 6 });
        devicePending = false;
        await inOrganization(
          runtime,
          principal,
          async (tx) => {
            const row = await readSecret(tx, orgA, secretId),
              payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(row)));
            expect.assert(payload.oauth?.session);
            payload.oauth.session.next_poll_at = 0;
            await tx
              .update(secrets)
              .set(
                cipher.encrypt(JSON.stringify(payload), {
                  org_id: orgA,
                  id: secretId,
                  revision: 1,
                }),
              )
              .where(eq(secrets.id, secretId));
          },
          true,
        );
        expect(
          await service.complete(
            write,
            await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
          ),
        ).toStrictEqual({ status: 'authorized' });
      } else {
        expect(start).toStrictEqual({ status: 'authorized' });
      }
      expect(
        await service.complete(
          write,
          await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
        ),
      ).toStrictEqual({ status: 'authorized' });
      await inOrganization(
        runtime,
        principal,
        async (tx) => {
          const row = await readSecret(tx, orgA, secretId),
            payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(row)));
          expect.assert(payload.oauth);
          payload.oauth.expires_at = 0;
          await tx
            .update(secrets)
            .set(
              cipher.encrypt(JSON.stringify(payload), { org_id: orgA, id: secretId, revision: 1 }),
            )
            .where(eq(secrets.id, secretId));
        },
        true,
      );
      const refreshRow = await inOrganization(runtime, principal, (tx) =>
        readSecret(tx, orgA, secretId),
      );
      const refresh = tenantFor(runtime, principal);
      const payload = await service.runtime(refresh, refreshRow, 120);
      expect(payload.history).toHaveLength(2);
      expect(payload.oauth?.access_token).toBe(payload.history[1]);
      const beforeFull = requests.length;
      const full = {
        ...payload,
        history: Array.from({ length: 128 }, (_, index) => `synthetic-history-${String(index)}`),
        oauth: { ...payload.oauth, expires_at: 0 },
      };
      await expect(
        service.runtime(
          refresh,
          {
            ...refreshRow,
            ...cipher.encrypt(JSON.stringify(full), { org_id: orgA, id: secretId, revision: 1 }),
          },
          120,
        ),
      ).rejects.toMatchObject({ code: 'SECRET_HISTORY_FULL' });
      expect(requests.length).toBe(beforeFull);

      await expect(
        service.runtime(
          refresh,
          {
            ...refreshRow,
            ...cipher.encrypt(
              JSON.stringify({ ...payload, oauth: { ...payload.oauth, expires_at: 0 } }),
              { org_id: orgA, id: secretId, revision: 1 },
            ),
          },
          4000,
        ),
      ).rejects.toMatchObject({ code: 'SECRET_TOKEN_LIFETIME' });
      const row = await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId));
      expect(row.check_status).toBe('authorized');
      expect(row.encrypted_token).not.toContain('synthetic');
      await expect(
        inOrganization(
          runtime,
          { actor: { kind: 'api-key', id: 'synthetic-b' }, org_id: orgB },
          (tx) => readSecret(tx, orgA, secretId),
        ),
      ).rejects.toMatchObject({ code: 'SECRET_NOT_FOUND' });
    }
  },
);

test.skipIf(!dbUrl)(
  'automatic MCP consent persists its issuer/client and refreshes short tokens',
  async () => {
    const { runtime, servers } = fixture();
    const principal = { actor: { kind: 'api-key' as const, id: 'synthetic-a' }, org_id: orgA };
    const issuer = 'https://login.example.com';
    const callback = 'https://api.example.com/v1/secrets/oauth/callback';
    const resource = 'https://api.example.com/mcp';
    let grants = 0,
      discovery = 0;
    const request: typeof publicOAuthRequest = (url, options) => {
      if (options.method === 'POST') {
        return Promise.resolve(
          Response.json({
            access_token: `short-access-${String(++grants)}`,
            refresh_token: `rotated-refresh-${String(grants)}`,
            token_type: 'Bearer',
            expires_in: 90,
          }),
        );
      }
      discovery++;
      if (url === resource) {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      if (url.includes('oauth-protected-resource')) {
        return Promise.resolve(
          Response.json({ resource, authorization_servers: [issuer], scopes_supported: ['read'] }),
        );
      }
      return Promise.resolve(
        Response.json({
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        }),
      );
    };
    const service = secretOAuth(cipher, callback, request);
    const input = secretCreateSchema.parse({
      id: uuid(),
      name: 'automatic-mcp',
      use: 'trial',
      destinations: ['https://api.example.com'],
      auth: { type: 'oauth2', resource, flow: 'authorization_code' },
      credentials: {},
    });
    const secretId = input.id;
    expect.assert(secretId);
    await inOrganization(
      runtime,
      principal,
      (tx) => createSecret(tx, { orgId: orgA, input, cipher }),
      true,
    );
    const start = await service.start(
      tenantFor(runtime, principal),
      await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
    );
    expect.assert('authorization_url' in start);
    const authorization = new URL(start.authorization_url);
    expect(authorization.searchParams.get('client_id')).toBe(
      'https://api.example.com/v1/public/oauth-client',
    );
    const state = authorization.searchParams.get('state');
    expect.assert(state);
    const complete = async (iss: string) =>
      service.complete(
        tenantFor(runtime, principal),
        await inOrganization(runtime, principal, (tx) => readSecret(tx, orgA, secretId)),
        new URLSearchParams({ state, code: 'synthetic-code', iss }),
      );
    await expect(complete('https://wrong.example.com')).rejects.toThrow();
    expect(grants).toBe(0);
    expect(await complete(issuer)).toStrictEqual({ status: 'authorized' });
    expect(discovery).toBe(3);
    const row = await inOrganization(
      runtime,
      principal,
      async (tx) => {
        const current = await readSecret(tx, orgA, secretId);
        const payload = credentialsPayloadSchema.parse(JSON.parse(cipher.decrypt(current)));
        expect.assert(payload.oauth);
        payload.oauth.expires_at = 0;
        const [updated] = await tx
          .update(secrets)
          .set({
            ...cipher.encrypt(JSON.stringify(payload), {
              org_id: orgA,
              id: secretId,
              revision: current.revision,
            }),
            updated_at: new Date(),
          })
          .where(eq(secrets.id, secretId))
          .returning();
        return updated;
      },
      true,
    );
    expect.assert(row);
    const refreshed = await service.runtime(tenantFor(runtime, principal), row, 30);
    expect(refreshed.history).toStrictEqual(['short-access-1', 'short-access-2']);
    expect(refreshed.oauth?.refresh_token).toBe('rotated-refresh-2');
    expect(discovery).toBe(3);
    const metadata = await servers.publicApi.inject({
      method: 'GET',
      url: '/v1/public/oauth-client',
    });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.json()).toStrictEqual({
      client_id: 'https://api.example.com/v1/public/oauth-client',
      client_name: 'Malm',
      redirect_uris: [callback],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  },
);

test.skipIf(!dbUrl)(
  'public OAuth callback rejects forged state without admitting organization access',
  async () => {
    const { servers } = fixture();
    const callback = await servers.publicApi.inject({
      method: 'GET',
      url: '/v1/secrets/oauth/callback?state=forged&code=synthetic',
    });
    expect({
      status: callback.statusCode,
      cache: callback.headers['cache-control'],
      body: callback.body,
    }).toStrictEqual({
      status: 400,
      cache: 'no-store',
      body: 'Authorization was not completed. Return to Malm, check the secret and authorize again. No evaluation was started.',
    });
    const protectedRoute = await servers.publicApi.inject({
      method: 'GET',
      url: `/v1/orgs/${orgA}/secrets`,
    });
    expect(protectedRoute.statusCode).toBe(401);
  },
);

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import type { Database } from '../../apps/api/src/database/connection.ts';
import { dbUrl, openDisposablePostgres } from '../support/disposable-postgres.fixture.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { secretCipher } from '../../apps/api/src/secrets/encryption.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';

const id = (n: number) => `61000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const org = id(1),
  other = id(2),
  evaluation = id(4);

describe.skipIf(!dbUrl)('OAuth CLI profiles on disposable PostgreSQL', () => {
  let api: Database;
  let closeDatabase: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const database = await openDisposablePostgres('oauth-profiles');
    closeDatabase = database.close;
    api = await database.connect('malm_api');
    await enrollOrganization(database.admin, org, 'Usage');
    await enrollOrganization(database.admin, other, 'Other');
    await database.admin
      .execute(sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id)
      VALUES (${evaluation},${org},${JSON.stringify({ evaluation_id: evaluation, name: 'Usage' })}::jsonb,'api-key','test')`);
  });
  afterAll(async () => {
    await closeDatabase?.();
  });

  test('OAuth profiles use the selected tenant and enforce membership and roles', async () => {
    const access = new Map([
      [
        'mcli_at_first-profile',
        {
          actor: { kind: 'user' as const, id: 'user_shared' },
          org_id: org,
          organization_name: 'Usage',
          oauth_role: 'org:member',
        },
      ],
      [
        'mcli_at_second-profile',
        {
          actor: { kind: 'user' as const, id: 'user_shared' },
          org_id: other,
          organization_name: 'Other',
          oauth_role: 'org:admin',
        },
      ],
      [
        'mcli_at_teammate',
        {
          actor: { kind: 'user' as const, id: 'user_teammate' },
          org_id: org,
          organization_name: 'Usage',
          oauth_role: 'org:admin',
        },
      ],
    ]);
    const cipher = secretCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });
    const requireAdmin = vi.fn(() =>
      Promise.reject(new ApiError(403, 'ORG_ADMIN_REQUIRED', 'Membership changed.')),
    );
    const servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      secrets: cipher,
      secretRedirectUri: 'https://api.example.com/v1/secrets/oauth/callback',
      verifyBuiltInApiKey: (secret) =>
        secret === 'malm_fixture'
          ? Promise.resolve({
              actor: { kind: 'api-key', id: 'fixture-key' },
              org_id: org,
              organization_name: 'Usage',
            })
          : Promise.reject(
              new ApiError(401, 'ORG_API_KEY_INVALID', 'Invalid organization API key.'),
            ),
      builtInCli: {
        requireAdmin,
        userIdentity: () => Promise.resolve({ email: 'shared@example.com' }),
        verify: (token) => {
          const principal = access.get(token);
          if (!principal) {
            return Promise.reject(
              new ApiError(403, 'ORG_MEMBERSHIP_REQUIRED', 'Membership removed.'),
            );
          }
          return Promise.resolve(principal);
        },
      },
    });
    const read = (token: string, url: string) =>
      servers.publicApi.inject({
        url,
        headers: {
          authorization: `Bearer ${token}`,
          'malm-credential-type': 'oauth',
          'malm-identity-details': '1',
        },
      });
    try {
      const first = await read('mcli_at_first-profile', '/v1/me');
      const second = await read('mcli_at_second-profile', '/v1/me');
      expect(first.json()).toStrictEqual({
        actor: { kind: 'user', id: 'user_shared' },
        organization: { id: org, name: 'Usage', status: 'active' },
        role: 'org:member',
        email: 'shared@example.com',
      });
      expect(second.json()).toStrictEqual({
        actor: { kind: 'user', id: 'user_shared' },
        organization: { id: other, name: 'Other', status: 'active' },
        role: 'org:admin',
        email: 'shared@example.com',
      });
      const list = (organization: string) => `/v1/orgs/${organization}/evaluations`;
      const member = await read('mcli_at_first-profile', list(org));
      const teammate = await read('mcli_at_teammate', list(org));
      expect(member.statusCode).toBe(200);
      expect(teammate.body).toBe(member.body);
      expect(member.body).toContain(evaluation);
      expect((await read('mcli_at_first-profile', list(other))).statusCode).toBe(404);
      expect((await read('mcli_at_second-profile', list(org))).statusCode).toBe(404);
      expect((await read('mcli_at_second-profile', list(other))).body).not.toContain(evaluation);
      const denied = await servers.publicApi.inject({
        method: 'DELETE',
        url: `/v1/orgs/${org}/secrets/${id(9)}`,
        payload: { expected_revision: 1 },
        headers: { authorization: 'Bearer mcli_at_first-profile', 'malm-credential-type': 'oauth' },
      });
      expect(denied.statusCode).toBe(403);
      const state = Buffer.from(
        JSON.stringify(
          cipher.encrypt(
            JSON.stringify({
              org_id: org,
              built_in_user_id: 'user_teammate',
              id: id(9),
              revision: 1,
              nonce: 'fixture',
              expires_at: Date.now() + 60_000,
            }),
            { org_id: 'oauth', id: 'callback', revision: 1 },
          ),
        ),
      ).toString('base64url');
      const callback = await servers.publicApi.inject({
        url: `/v1/secrets/oauth/callback?state=${state}&code=fixture`,
      });
      expect(callback.statusCode).toBe(400);
      expect(requireAdmin).toHaveBeenCalledExactlyOnceWith(org, 'user_teammate');
      access.delete('mcli_at_first-profile');
      expect((await read('mcli_at_first-profile', list(org))).statusCode).toBe(403);
      expect((await read('mcli_at_teammate', list(org))).statusCode).toBe(200);
      const legacy = await servers.publicApi.inject({
        url: '/v1/me',
        headers: { authorization: 'Bearer malm_fixture' },
      });
      expect(legacy.json()).toStrictEqual({
        actor: { kind: 'api-key', id: 'fixture-key' },
        organization: { id: org, name: 'Usage', status: 'active' },
      });
    } finally {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
      await servers.telemetry.shutdown();
    }
  });
});

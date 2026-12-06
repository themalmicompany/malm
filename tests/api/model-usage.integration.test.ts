import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { ApiError } from '@malm/contracts';
import type { Database } from '../../apps/api/src/database/connection.ts';
import { dbUrl, openDisposablePostgres, runCli } from '../support/disposable-postgres.fixture.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { buildServers } from '../../apps/api/src/server.ts';
import { connectionCipher } from '../../apps/api/src/connections/encryption.ts';
import {
  bundledPriceSnapshot,
  normalizePrices,
  priceSourceUrl,
  publicPriceRates,
  syncPrices,
} from '../../apps/api/src/evals/model-gateway/prices.ts';
import { beginModelCall } from '../../apps/api/src/evals/model-gateway/metering.ts';
import { listModelPrices, readModelUsage } from '../../apps/api/src/evals/model-gateway/queries.ts';
import { priceQuerySchema, usageQuerySchema, usagePageSchema } from '@malm/eval-contracts';
import { modelGrantSchema } from '../../apps/api/src/evals/model-gateway/gateway.schema.ts';
import { enrollOrganization } from '../support/organizations.fixture.ts';
import { unusedBuiltIn } from '../../apps/api/src/auth/built-in/unused.fixture.ts';

const id = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const org = id(1),
  other = id(2),
  execution = id(3),
  evaluation = id(4);
const query = () =>
  usageQuerySchema.parse({
    from: new Date(Date.now() - 60000).toISOString(),
    to: new Date(Date.now() + 60000).toISOString(),
    limit: 1,
  });
const snapshot = (rate = 0.000001) => ({
  revision: 'a'.repeat(40),
  items: normalizePrices(
    Object.fromEntries(
      ['anthropic', 'openai', 'deepseek'].map((provider) => [
        provider === 'deepseek' ? 'flash' : provider,
        {
          litellm_provider: provider,
          mode: 'chat',
          input_cost_per_token: rate,
          output_cost_per_token: 0.000002,
        },
      ]),
    ),
  ),
});

describe.skipIf(!dbUrl)('model catalog and usage on disposable PostgreSQL', () => {
  let admin: Database, gateway: Database, api: Database;
  let closeDatabase: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const database = await openDisposablePostgres('usage');
    closeDatabase = database.close;
    admin = database.admin;
    gateway = await database.connect('malm_gateway');
    api = await database.connect('malm_api');
    await enrollOrganization(admin, org, 'Usage');
    await enrollOrganization(admin, other, 'Other');
    await admin.execute(sql`INSERT INTO malm.evaluations(id,org_id,config,created_by_kind,created_by_id)
      VALUES (${evaluation},${org},${JSON.stringify({ evaluation_id: evaluation, name: 'Usage' })}::jsonb,'api-key','test')`);
    await admin.execute(sql`INSERT INTO malm.executions(id,org_id,evaluation_id,config,inputs,selection,status,current_request_id,created_by_kind,created_by_id)
      VALUES (${execution},${org},${evaluation},${JSON.stringify({ evaluation_id: evaluation })}::jsonb,'{}','{"manifest":null,"trials":[]}','queued',${id(5)},'api-key','test')`);
    await admin.execute(sql`INSERT INTO malm.execution_requests(id,execution_id,org_id,kind,request,resources,request_sha256)
      VALUES (${id(5)},${execution},${org},'submit','{}','{}',${'b'.repeat(64)})`);
    await admin.execute(sql`INSERT INTO malm.execution_states(execution_id,org_id)
      VALUES (${execution},${org})`);
  });
  afterAll(async () => {
    await closeDatabase?.();
  });

  /** Restore the empty catalog the following sync tests expect. */
  const resetPrices = async () => {
    await admin.execute(sql`DELETE FROM malm.model_prices`);
    await admin.execute(sql`DELETE FROM malm.model_price_syncs`);
  };

  const readPrice = (model: string) =>
    inOrganization(api, { actor: { kind: 'api-key', id: 'test' }, org_id: org }, (db) =>
      listModelPrices(db, priceQuerySchema.parse({ provider: 'deepseek', model })),
    );

  const syncState = async () =>
    (
      await admin.execute(
        sql`SELECT status, checked_at::text AS checked_at, succeeded_at::text AS succeeded_at
          FROM malm.model_price_syncs WHERE source='litellm'`,
      )
    ).rows;

  const priceVersions = async (provider: string, model: string) =>
    (
      await admin.execute(
        sql`SELECT source_revision FROM malm.model_prices
          WHERE provider=${provider} AND model=${model} ORDER BY observed_at, id`,
      )
    ).rows;

  describe('price synchronization', () => {
    afterEach(resetPrices);

    test('bootstraps the bundled catalog when the price source is unreachable', async () => {
      const fetch = vi.fn(() => Promise.reject(new Error('offline')));
      await expect(syncPrices(gateway, { fetch })).rejects.toThrow('last valid prices retained');
      expect(fetch).toHaveBeenCalledTimes(1);
      const [total] = (
        await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_prices`)
      ).rows;
      expect(total).toStrictEqual({ count: bundledPriceSnapshot().items.length });
      const bundled = bundledPriceSnapshot().items.find(
        ({ provider, model }) => provider === 'deepseek' && model === 'deepseek-flash',
      );
      expect.assert(bundled);
      const page = await readPrice(bundled.model);
      expect(
        page.items.map(({ provider, model, rates, source_url }) => ({
          provider,
          model,
          rates,
          source_url,
        })),
      ).toStrictEqual([
        {
          provider: 'deepseek',
          model: bundled.model,
          rates: publicPriceRates(bundled.rates),
          source_url: priceSourceUrl(bundledPriceSnapshot().revision),
        },
      ]);
      expect(page.sync_status).toBe('failed');
      expect(page.last_success_at).toBeNull();
    });

    test('publishes only the bundled catalog when price sync is disabled', async () => {
      const fetch = vi.fn(() => Promise.reject(new Error('must not fetch')));
      expect(await syncPrices(gateway, { fetch, mode: 'bundled' })).toStrictEqual({
        changed: bundledPriceSnapshot().items.length,
        source_revision: bundledPriceSnapshot().revision,
      });
      expect(fetch).not.toHaveBeenCalled();
      const page = await readPrice('deepseek-flash');
      expect(page.sync_status).toBe('never');
      expect(page.last_checked_at).toBeNull();
      expect(page.last_success_at).toBeNull();
      expect(page.items.map(({ source_url }) => source_url)).toStrictEqual([
        priceSourceUrl(bundledPriceSnapshot().revision),
      ]);
    });

    test('a later online sync supersedes only bundle rows whose price changed', async () => {
      await syncPrices(gateway, { mode: 'bundled' });
      const online = normalizePrices({
        'deepseek-flash': {
          litellm_provider: 'deepseek',
          mode: 'chat',
          input_cost_per_token: 0.000007,
          output_cost_per_token: 0.000008,
        },
        'claude-online': {
          litellm_provider: 'anthropic',
          mode: 'chat',
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
        'gpt-online': {
          litellm_provider: 'openai',
          mode: 'chat',
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
      });
      expect(
        await syncPrices(gateway, {
          fetch: () => Promise.resolve({ revision: 'b'.repeat(40), items: online }),
        }),
      ).toStrictEqual({ changed: 3, source_revision: 'b'.repeat(40) });
      const page = await readPrice('deepseek-flash');
      expect(
        page.items.map(({ rates, source_url }) => ({
          input: rates.input,
          output: rates.output,
          source_url,
        })),
      ).toStrictEqual([
        {
          input: '0.000007',
          output: '0.000008',
          source_url: priceSourceUrl('b'.repeat(40)),
        },
      ]);
      expect(await priceVersions('deepseek', 'deepseek-flash')).toStrictEqual([
        { source_revision: bundledPriceSnapshot().revision },
        { source_revision: 'b'.repeat(40) },
      ]);
      const untouched = await readPrice('deepseek-chat');
      expect(untouched.items.map(({ source_url }) => source_url)).toStrictEqual([
        priceSourceUrl(bundledPriceSnapshot().revision),
      ]);
    });

    test('off mode adds missing bundled models and never replaces existing prices', async () => {
      const online = normalizePrices({
        'deepseek-flash': {
          litellm_provider: 'deepseek',
          mode: 'chat',
          input_cost_per_token: 0.000007,
          output_cost_per_token: 0.000008,
        },
        'claude-online': {
          litellm_provider: 'anthropic',
          mode: 'chat',
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
        'gpt-online': {
          litellm_provider: 'openai',
          mode: 'chat',
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
      });
      await syncPrices(gateway, {
        fetch: () => Promise.resolve({ revision: 'c'.repeat(40), items: online }),
      });
      expect(await syncPrices(gateway, { mode: 'bundled' })).toStrictEqual({
        changed: bundledPriceSnapshot().items.length - 1,
        source_revision: bundledPriceSnapshot().revision,
      });
      const existing = await readPrice('deepseek-flash');
      expect(
        existing.items.map(({ rates, source_url }) => ({
          input: rates.input,
          source_url,
        })),
      ).toStrictEqual([{ input: '0.000007', source_url: priceSourceUrl('c'.repeat(40)) }]);
      const [added] = (
        await admin.execute(
          sql`SELECT source_revision FROM malm.model_prices
            WHERE provider='deepseek' AND model='deepseek-chat'`,
        )
      ).rows;
      expect(added).toStrictEqual({ source_revision: bundledPriceSnapshot().revision });
      const [total] = (
        await admin.execute(sql`SELECT count(*)::int AS count FROM malm.model_prices`)
      ).rows;
      expect(total).toStrictEqual({ count: bundledPriceSnapshot().items.length + 2 });
    });

    test('off mode with prices present leaves the sync status alone and names no revision', async () => {
      await syncPrices(gateway, { mode: 'bundled' });
      await admin.execute(
        sql`INSERT INTO malm.model_price_syncs(source, checked_at, succeeded_at, status)
          VALUES ('litellm','2020-01-01T00:00:00Z','2020-01-01T00:00:00Z','ok')`,
      );
      const before = await syncState();
      expect(before).toHaveLength(1);
      expect(before[0]?.['status']).toBe('ok');
      expect(await syncPrices(gateway, { mode: 'bundled' })).toStrictEqual({ changed: 0 });
      expect(await syncState()).toStrictEqual(before);
    });

    test('imports once, versions changes, retains last-good catalog after failure and denies customer writes', async () => {
      expect(await syncPrices(gateway, { fetch: () => Promise.resolve(snapshot()) })).toStrictEqual(
        {
          changed: 3,
          source_revision: 'a'.repeat(40),
        },
      );
      expect(await syncPrices(gateway, { fetch: () => Promise.resolve(snapshot()) })).toStrictEqual(
        {
          changed: 0,
          source_revision: 'a'.repeat(40),
        },
      );
      expect(
        await syncPrices(gateway, { fetch: () => Promise.resolve(snapshot(0.000003)) }),
      ).toStrictEqual({
        changed: 3,
        source_revision: 'a'.repeat(40),
      });
      await expect(
        syncPrices(gateway, { fetch: () => Promise.reject(new Error('network')) }),
      ).rejects.toThrow('last valid prices retained');
      const page = await inOrganization(
        api,
        { actor: { kind: 'api-key', id: 'test' }, org_id: org },
        (db) =>
          listModelPrices(db, priceQuerySchema.parse({ provider: 'deepseek', model: 'flash' })),
      );
      expect(
        page.items.map(({ provider, model, rates }) => ({ provider, model, rates })),
      ).toStrictEqual([
        {
          provider: 'deepseek',
          model: 'flash',
          rates: {
            input: '0.000003',
            output: '0.000002',
            cache_read: null,
            cache_write: null,
            cache_write_1h: null,
          },
        },
      ]);
      expect(page.sync_status).toBe('failed');
      await expect(api.execute(sql`DELETE FROM malm.model_prices`)).rejects.toThrow();
      await expect(
        gateway.execute(sql`UPDATE malm.model_prices SET model='changed'`),
      ).rejects.toThrow();
    });
  });

  test('costs use exact decimals, stay pinned after price changes and cannot be finalized twice', async () => {
    await syncPrices(gateway, { fetch: () => Promise.resolve(snapshot(0.000003)) });
    const claims = modelGrantSchema.parse({
      worker_id: id(6),
      token_version: 1,
      execution_id: execution,
      request_id: id(7),
      owner_epoch: 1,
      trial_id: 'trial',
      attempt: 1,
      provider: 'deepseek',
      model: 'flash',
      operation: 'chat-completions',
      issuer: 'malm-model',
      audience: 'malm-worker-model',
      org_id: org,
      action_revision: 1,
      allocation_id: id(8),
      redis_run_id: 'a'.repeat(40),
      calls: 10,
      tokens: 1000,
      iat: 1,
      exp: 9999999999,
    });
    const finish = await beginModelCall(gateway, claims);
    await syncPrices(gateway, { fetch: () => Promise.resolve(snapshot(0.000009)) });
    const measured = {
      usage: { input: 10, output: 5, cache_read: 0, cache_write: 0, cache_write_1h: 0 },
      model: 'flash',
      tier: null,
    };
    await finish(measured);
    await finish({ usage: null, model: null, tier: null });
    await beginModelCall(gateway, claims); // Simulated crash: pending row remains visible.
    const selected = query();
    const first = await inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'test' }, org_id: org },
      (db) => readModelUsage(db, org, selected),
    );
    expect(first.summary).toStrictEqual({
      recorded_tokens: {
        input: 10,
        output: 5,
        cache_read: 0,
        cache_write: 0,
        cache_write_1h: 0,
      },
      calls: 2,
      incomplete_calls: 1,
      unpriced_calls: 1,
      cost_usd: '0.000040000000000000',
      coverage: 'partial',
    });
    expect(first.items[0]?.cost_usd).toBe('0.000040000000000000');
    expect(first.next_cursor).not.toBeNull();
    expect.assert(first.next_cursor);
    const second = await inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'test' }, org_id: org },
      (db) => readModelUsage(db, org, { ...selected, cursor: first.next_cursor ?? undefined }),
    );
    expect(second.summary).toStrictEqual(first.summary);
    expect(second.items.map(({ status, cost_usd }) => ({ status, cost_usd }))).toStrictEqual([
      { status: 'pending', cost_usd: null },
    ]);
    expect(second.next_cursor).toBeNull();
    const foreign = await inOrganization(
      api,
      { actor: { kind: 'api-key', id: 'other' }, org_id: other },
      (db) => readModelUsage(db, org, selected),
    );
    expect(foreign.items).toStrictEqual([]);
    expect(foreign.summary.calls).toBe(0);
  });

  test('HTTP requires authentication, checks org ownership and returns UI-ready contracts', async () => {
    const servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      verifyBuiltInApiKey: () =>
        Promise.resolve({ actor: { kind: 'api-key', id: 'test' }, org_id: org }),
    });
    try {
      const params = new URLSearchParams({ from: query().from, to: query().to });
      expect(
        (await servers.publicApi.inject({ url: `/v1/orgs/${org}/usage?${params.toString()}` }))
          .statusCode,
      ).toBe(401);
      const headers = { authorization: 'Bearer malm_synthetic-key' };
      const response = await servers.publicApi.inject({
        url: `/v1/orgs/${org}/usage?${params.toString()}`,
        headers,
      });
      expect(response.statusCode).toBe(200);
      expect(usagePageSchema.parse(response.json()).summary.calls).toBe(2);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(
        (
          await servers.publicApi.inject({
            url: `/v1/orgs/${other}/usage?${params.toString()}`,
            headers,
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (await servers.publicApi.inject({ url: `/v1/orgs/${org}/usage?from=wrong`, headers }))
          .statusCode,
      ).toBe(400);
    } finally {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
    }
  });

  test('built or packed CLI reads real database-backed prices and usage without host credentials', async () => {
    const servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      verifyBuiltInApiKey: () =>
        Promise.resolve({ actor: { kind: 'api-key', id: 'test' }, org_id: org }),
    });
    const origin = await servers.publicApi.listen({ host: '127.0.0.1', port: 0 });
    const run = async (args: string[], code = 0) => {
      const result = await runCli(origin, args, {
        env: { PATH: process.env['PATH'], MALM_API_KEY: 'malm_synthetic-key' },
        timeout: 15000,
      });
      expect({ code: result.code, stderr: result.stderr }).toStrictEqual({ code, stderr: '' });
      return result.stdout;
    };
    try {
      expect(await run(['usage', '--cursor', id(20)], 1)).toContain('USAGE_CURSOR_PERIOD_REQUIRED');
      expect(await run(['models', 'show', 'deepseek/flash'])).toContain('0.000009');
      const period = query();
      const output: unknown = JSON.parse(
        await run(['usage', '--since', period.from, '--until', period.to]),
      );
      expect.assert(output !== null && typeof output === 'object' && 'data' in output);
      expect(usagePageSchema.parse(output.data).summary.calls).toBe(2);
    } finally {
      await Promise.all([servers.publicApi.close(), servers.privateApi.close()]);
    }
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
    const cipher = connectionCipher({ active: 'test', keys: { test: 'ab'.repeat(32) } });
    const requireAdmin = vi.fn(() =>
      Promise.reject(new ApiError(403, 'ORG_ADMIN_REQUIRED', 'Membership changed.')),
    );
    const servers = await buildServers({
      ...unusedBuiltIn,
      pool: api,
      connections: cipher,
      connectionRedirectUri: 'https://api.example.com/v1/connections/oauth/callback',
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
        url: `/v1/orgs/${org}/connections/${id(9)}`,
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
            'oauth',
            'callback',
            1,
          ),
        ),
      ).toString('base64url');
      const callback = await servers.publicApi.inject({
        url: `/v1/connections/oauth/callback?state=${state}&code=fixture`,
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

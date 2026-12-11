import { openDatabase } from '../../../database/connection.ts';
import { mtestEvalConfigSchema } from '@malm/eval-contracts';
import { sql, TransactionRollbackError } from 'drizzle-orm';
import { expect, test } from 'vitest';
import {
  controllerCredentialsLive,
  controllerPreparationCredentialsLive,
} from './credential-gates.ts';

const databaseUrl = process.env['MALM_TEST_DATABASE_URL'];
const scope = {
  org_id: '40000000-0000-4000-8000-000000000001',
  execution_id: '40000000-0000-4000-8000-000000000002',
  request_id: '40000000-0000-4000-8000-000000000003',
  trial_id: 'scenario-0-coding-agent-0-repeat-1',
  attempt: 1,
};
const destination = 'https://target.example.invalid';
const policy = {
  reference: 'TARGET_REF',
  revision: 1,
  purpose: 'product-test' as const,
  destination,
};
const observerId = '70000000-0000-4000-8000-000000000001';
const config = mtestEvalConfigSchema.parse({
  name: 'Fixture evaluation',
  evaluation_id: 'fixture-evaluation',
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.invalid/logo.svg',
    product: { id: 'mtest', name: 'MTEST' },
  },
  source: { kind: 'npm', package: 'example', version: '1.0.0' },
  interface: { kind: 'cli', command: 'example' },
  env: {
    MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' },
    TARGET: { kind: 'env', from_env: policy.reference },
  },
  agents: [{ kind: 'codex', model: 'gpt-5.5', auth: { kind: 'api-key', key_env: 'MODEL_KEY' } }],
  settings: { repetitions: 1, concurrency: 1 },
  scenarios: [
    {
      id: 'observe',
      prompt: 'Update the fixture.',
      requirements: [{ id: 'protected-fields', kind: 'linear-observation' }],
      observation: {
        kind: 'linear_mtest_update',
        read_connection: {
          kind: 'connection',
          name: 'observer',
          id: observerId,
          revision: 2,
          field: 'token',
        },
        allocations: [{ agent_index: 0, repetition: 1, issue_id: observerId }],
      },
    },
  ],
});

test.skipIf(!databaseUrl)(
  'trial and preparation gates enforce connection pin liveness and isolation',
  async () => {
    expect.assert(databaseUrl);
    const url = new URL(databaseUrl);
    expect(url.hostname).toBe('127.0.0.1');
    const db = openDatabase(databaseUrl);
    try {
      await db
        .transaction(async (client) => {
          // This transaction also rolls back the synthetic schema. An existing schema is refused.
          await client.execute(
            sql.raw(`
        CREATE SCHEMA malm;
        CREATE TABLE malm.organizations (id uuid primary key, status text);
        CREATE TABLE malm.executions (org_id uuid, id uuid, config jsonb);
        CREATE TABLE malm.model_grants (org_id uuid, execution_id uuid, scope jsonb);
        CREATE TABLE malm.connections (
          org_id uuid, id uuid, revision integer, status text, kind text, auth jsonb, destinations jsonb, name text, check_status text,
          use text DEFAULT 'trial'
        );
        INSERT INTO malm.organizations VALUES
          ('40000000-0000-4000-8000-000000000001','active');
        INSERT INTO malm.connections VALUES
          ('40000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000002',2,'active','static','{"type":"static","fields":["token"]}','["https://target.example.invalid"]','observer');
      `),
          );
          await client.execute(
            sql`INSERT INTO malm.executions VALUES (${scope.org_id},${scope.execution_id},${JSON.stringify(config)}::jsonb)`,
          );
          await client.execute(
            sql`INSERT INTO malm.model_grants VALUES (${scope.org_id},${scope.execution_id},${JSON.stringify({ ...scope, purpose: 'task', credential_policy: [policy] })}::jsonb)`,
          );
          const secret = (extra: { revision?: number; status?: string; fields?: string[] }) => ({
            org_id: scope.org_id,
            id: '70000000-0000-4000-8000-000000000003',
            revision: extra.revision ?? policy.revision,
            status: extra.status ?? 'active',
            kind: 'static',
            auth: { type: 'static', fields: extra.fields ?? ['value'] },
            destinations: [destination],
            name: policy.reference,
          });
          // One row holds the target secret; each case rewrites that single identity.
          await client.execute(
            sql`INSERT INTO malm.connections VALUES (${secret({}).org_id},${secret({}).id},${secret({}).revision},${secret({}).status},${secret({}).kind},${JSON.stringify(secret({}).auth)}::jsonb,${JSON.stringify(secret({}).destinations)}::jsonb,${secret({}).name})`,
          );
          for (const [label, update, live] of [
            ['active exact revision', sql`SELECT 1`, true],
            ['model use', sql`UPDATE malm.connections SET use='model'`, false],
            ['trial use again', sql`UPDATE malm.connections SET use='trial'`, true],
            [
              'observer alias',
              sql`UPDATE malm.connections SET id=${observerId} WHERE name=${policy.reference}`,
              false,
            ],
            [
              'revision only available in another tenant',
              sql`UPDATE malm.connections SET revision=3`,
              false,
            ],
            [
              'missing field',
              sql`UPDATE malm.connections SET auth='{"type":"static","fields":["token"]}'::jsonb`,
              false,
            ],
            [
              'disabled environment secret',
              sql`UPDATE malm.connections SET status='disabled'`,
              false,
            ],
          ] as const) {
            await client.execute(update);
            expect(await controllerCredentialsLive(client, scope), label).toBe(live);
            expect(await controllerCredentialsLive(client, scope, [policy]), label).toBe(live);
            expect(
              await controllerPreparationCredentialsLive(client, scope.org_id, {
                config,
                policy: [policy],
              }),
              label,
            ).toBe(live);
          }
          // The connection is live, but the execution config carries no pin for it.
          // Setup writes pins from the lock or the stored evaluation, so an unpinned
          // reference must keep the gate closed.
          await client.execute(
            sql`UPDATE malm.connections SET id='70000000-0000-4000-8000-000000000003', revision=${policy.revision}, status='active', auth='{"type":"static","fields":["value"]}'::jsonb`,
          );
          await client.execute(
            sql`UPDATE malm.executions SET config=jsonb_set(config,'{env,TARGET}','{"kind":"connection","name":"unpinned-target","field":"value"}'::jsonb)`,
          );
          expect(await controllerCredentialsLive(client, scope), 'unpinned connection').toBe(false);
          expect(
            await controllerCredentialsLive(client, scope, [policy]),
            'unpinned connection',
          ).toBe(false);
          expect(
            await controllerPreparationCredentialsLive(client, scope.org_id, {
              config,
              policy: [policy],
            }),
            'unpinned connection does not affect preparation',
          ).toBe(true);
          // An authorized OAuth Connection is pinned by its access token, not a stored field.
          const oauthId = '70000000-0000-4000-8000-000000000004';
          await client.execute(
            sql`INSERT INTO malm.connections VALUES (${scope.org_id},${oauthId},1,'active','oauth2','{"type":"oauth2"}'::jsonb,${JSON.stringify([destination])}::jsonb,'oauth-target')`,
          );
          await client.execute(
            sql`UPDATE malm.connections SET check_status='authorized' WHERE id=${oauthId}`,
          );
          const pin = (extra: { id?: string; revision?: number; field?: string }) => sql`
            UPDATE malm.executions SET config=jsonb_set(config,'{env,TARGET}',${JSON.stringify({ kind: 'connection', name: 'oauth-target', id: extra.id ?? oauthId, revision: extra.revision ?? 1, field: extra.field ?? 'access_token' })}::jsonb)`;
          for (const [label, update, live] of [
            ['authorized oauth access_token', pin({}), true],
            ['oauth wrong field', pin({ field: 'value' }), false],
            ['oauth stale revision', pin({ revision: 2 }), false],
            ['oauth observer alias', pin({ id: observerId }), false],
          ] as const) {
            await client.execute(update);
            expect(await controllerCredentialsLive(client, scope, []), label).toBe(live);
          }
          await client.execute(pin({}));
          await client.execute(
            sql`UPDATE malm.connections SET status='disabled' WHERE id=${oauthId}`,
          );
          expect(await controllerCredentialsLive(client, scope, []), 'disabled oauth').toBe(false);
          await client.execute(
            sql`UPDATE malm.connections SET status='active', check_status='reconnect-required' WHERE id=${oauthId}`,
          );
          expect(await controllerCredentialsLive(client, scope, []), 'unauthorized oauth').toBe(
            false,
          );
        })
        .catch((error: unknown) => {
          if (!(error instanceof TransactionRollbackError)) {
            throw error;
          }
        });
    } finally {
      await db.$client.end();
    }
  },
);

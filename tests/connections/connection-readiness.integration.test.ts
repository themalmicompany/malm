import { expect, test } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { connectionCreateSchema, connectionMetadataSchema } from '@malm/contracts';
import { connections } from '../../apps/api/src/evals/database/tables/connections.ts';
import { config as fixtureConfig } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { hostedEvalConfigSchema } from '@malm/eval-contracts';
import { attachSetupConnections } from '../../apps/cli/src/api-client/connections/setup.ts';
import { executionCredentialReadiness } from '../../apps/api/src/evals/executions/admission.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { createConnection } from '../../apps/api/src/connections/service.ts';

import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useConnectionSuite,
  orgA,
  orgB,
  destinations,
  auth,
  cipher,
  token,
  headers,
  fixture,
} from './connection-suite.fixture.ts';

useConnectionSuite();

test.skipIf(!dbUrl)(
  'connection readiness requires authorized connections; disable forbids new use',
  async () => {
    const { servers, runtime, origin } = fixture();
    const fileSecret = '{"opaque":"synthetic-private-file"}';
    const connectionId = '00000000-0000-4000-8000-000000000001',
      secondId = '00000000-0000-4000-8000-000000000002',
      evaluation = uuid();
    const path = `/v1/orgs/${orgA}/connections`;
    const create = await servers.publicApi.inject({
      method: 'POST',
      url: path,
      headers,
      payload: {
        id: connectionId,
        name: 'example-worker',
        use: 'trial',
        auth: { type: 'static', fields: ['api_key', 'config_file'] },
        destinations,
        credentials: { api_key: token, config_file: fileSecret },
      },
    });
    expect(create.statusCode).toBe(201);
    expect(
      (
        await servers.publicApi.inject({
          method: 'POST',
          url: path,
          headers,
          payload: {
            id: secondId,
            name: 'another-target',
            use: 'trial',
            auth,
            destinations,
            credentials: { api_key: 'synthetic-other-secret' },
          },
        })
      ).statusCode,
    ).toBe(201);

    const config = hostedEvalConfigSchema.parse({
      ...fixtureConfig,
      name: 'Example test',
      evaluation_id: evaluation,
      source: { kind: 'npm', package: '@example/cli', version: '4.0.0' },
      interface: { kind: 'cli', command: 'example' },
      agents: [
        {
          kind: 'opencode',
          model: 'deepseek/deepseek-flash',
          auth: { kind: 'api-key', key_env: 'MODEL_KEY' },
        },
      ],
      env: {
        MODEL_KEY: { kind: 'env', from_env: 'MODEL_KEY' },
        OTHER_KEY: {
          kind: 'connection',
          name: 'another-target',
          id: secondId,
          revision: 1,
          field: 'api_key',
        },
        CLIENT_CONFIG: {
          kind: 'connection',
          name: 'example-worker',
          id: connectionId,
          revision: 1,
          field: 'config_file',
        },
        EXAMPLE_TOKEN: {
          kind: 'connection',
          name: 'example-worker',
          id: connectionId,
          revision: 1,
          field: 'api_key',
        },
      },
      settings: { repetitions: 1, concurrency: 1 },
    });
    const target = config.env?.['EXAMPLE_TOKEN'];
    expect.assert(target?.kind === 'connection');
    expect.assert(config.env);
    config.env['EXAMPLE_TOKEN'] = {
      kind: 'connection',
      name: target.name,
      field: target.field,
    };
    expect(
      await attachSetupConnections(
        config,
        {
          profile: 'default',
          origin,
          key: 'malm_synthetic-a',
          identity: {
            actor: { kind: 'api-key', id: 'synthetic-a' },
            organization: {
              id: orgA,
              status: 'active',
            },
          },
        },
        { human: false, refresh: false },
      ),
    ).toStrictEqual({
      'example-worker': 'not_checked',
      'another-target': 'not_checked',
    });
    expect(config.env['EXAMPLE_TOKEN']).toStrictEqual(target);
    const blockers = () =>
      inOrganization(
        runtime,
        { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
        async (tx) => (await executionCredentialReadiness(tx, config)).blockers,
      );
    expect(await blockers()).toStrictEqual([]);
    expect(
      (
        await servers.publicApi.inject({
          method: 'DELETE',
          url: `${path}/${connectionId}`,
          headers,
          payload: { expected_revision: 1 },
        })
      ).statusCode,
    ).toBe(200);
    expect(await blockers()).toStrictEqual([
      {
        code: 'CONNECTION_NOT_READY',
        message:
          'Connection example-worker is missing, changed, disabled or unauthorized. Select and authorize the intended connection with malm eval setup; no execution was submitted.',
      },
      {
        code: 'CONNECTION_NOT_READY',
        message:
          'Connection example-worker is missing, changed, disabled or unauthorized. Select and authorize the intended connection with malm eval setup; no execution was submitted.',
      },
    ]);
  },
);

test.skipIf(!dbUrl)(
  'observation admission refuses a missing, disabled or shared observer connection',
  async () => {
    const { runtime } = fixture();
    await inOrganization(
      runtime,
      { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
      async (tx) => {
        const observer = await createConnection(tx, {
          orgId: orgA,
          input: connectionCreateSchema.parse({
            id: uuid(),
            name: 'mtest-linear-reader',
            use: 'trial',
            destinations: ['https://api.linear.app'],
            auth: { type: 'static', fields: ['read_token'] },
            credentials: { read_token: 'synthetic-observation-token' },
          }),
          cipher,
        });
        const allocations = fixtureConfig.agents.flatMap((_agent, coding_agent_index) =>
          Array.from({ length: fixtureConfig.settings.repetitions }, (_repeat, index) => ({
            agent_index: coding_agent_index,
            repetition: index + 1,
            issue_id: uuid(),
          })),
        );
        const declaring = (read_connection: Record<string, unknown>) =>
          hostedEvalConfigSchema.parse({
            ...fixtureConfig,
            source: { kind: 'npm', package: '@example/cli', version: '1.0.0' },
            scenarios: fixtureConfig.scenarios.map((scenario, index) =>
              index === 0
                ? {
                    ...scenario,
                    observation: {
                      kind: 'linear_mtest_update',
                      read_connection,
                      allocations,
                    },
                  }
                : scenario,
            ),
          });
        const ready = declaring({
          kind: 'connection',
          name: observer.name,
          field: 'read_token',
          id: observer.id,
          revision: observer.revision,
        });
        expect((await executionCredentialReadiness(tx, ready)).blockers).toStrictEqual([]);

        const unpinned = declaring({
          kind: 'connection',
          name: observer.name,
          field: 'read_token',
        });
        expect((await executionCredentialReadiness(tx, unpinned)).blockers).toStrictEqual([
          {
            code: 'CONNECTION_REQUIRED',
            message: `Observer connection ${observer.name} is not synchronized. Select it with malm eval setup before execution.`,
          },
        ]);

        const shared = hostedEvalConfigSchema.parse({
          ...ready,
          interface: { kind: 'cli', command: 'example' },
          env: {
            ...ready.env,
            OBSERVER_TOKEN: {
              kind: 'connection',
              name: observer.name,
              field: 'read_token',
              id: observer.id,
              revision: observer.revision,
            },
          },
        });
        expect((await executionCredentialReadiness(tx, shared)).blockers).toStrictEqual([
          {
            code: 'CONNECTION_CHANGED',
            message: `Observer connection ${observer.name} is missing, changed or inactive, or shares the agent credential. Select a separate active static Connection for https://api.linear.app with malm eval setup.`,
          },
        ]);

        await tx
          .update(connections)
          .set({ status: 'disabled' })
          .where(and(eq(connections.org_id, orgA), eq(connections.id, observer.id)));
        expect((await executionCredentialReadiness(tx, ready)).blockers[0]?.code).toStrictEqual(
          'CONNECTION_CHANGED',
        );
      },
      true,
    );
  },
);

test.skipIf(!dbUrl)('generic named fields, file bindings and destination checks', async () => {
  const { runtime } = fixture();
  await inOrganization(
    runtime,
    { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
    async (tx) => {
      const input = connectionCreateSchema.parse({
        id: uuid(),
        name: 'generic-file',
        use: 'trial',
        destinations,
        auth: { type: 'static', fields: ['username', 'password', 'config_json'] },
        credentials: {
          username: 'synthetic-user',
          password: 'synthetic-password',
          config_json: '{"key":"synthetic-file"}\n',
        },
      });
      const saved = await createConnection(tx, { orgId: orgA, input, cipher });
      expect(saved.fields).toStrictEqual(['username', 'password', 'config_json']);
      const config = hostedEvalConfigSchema.parse({
        ...fixtureConfig,
        interface: { kind: 'cli', command: 'example' },
        source: { kind: 'npm', package: '@example/cli', version: '1.0.0' },
        env: {
          ...fixtureConfig.env,
          USER_NAME: {
            kind: 'connection',
            name: saved.name,
            field: 'username',
            id: saved.id,
            revision: 1,
          },
          CLIENT_CONFIG: {
            kind: 'connection',
            name: saved.name,
            field: 'config_json',
            id: saved.id,
            revision: 1,
          },
        },
      });
      expect((await executionCredentialReadiness(tx, config)).blockers).toStrictEqual([]);
      const wrongField = hostedEvalConfigSchema.parse({
        ...config,
        env: {
          ...fixtureConfig.env,
          SECRET: {
            kind: 'connection',
            name: saved.name,
            field: 'missing',
            id: saved.id,
            revision: 1,
          },
        },
      });
      expect((await executionCredentialReadiness(tx, wrongField)).blockers).toHaveLength(1);
      const wrongOrigin = hostedEvalConfigSchema.parse({
        ...config,
        source: undefined,
        interface: {
          kind: 'mcp-http',
          server_name: 'external',
          url: 'https://other.example.com/mcp',
          auth: { key_env: 'USER_NAME', header: 'x-api-key' },
        },
      });
      expect((await executionCredentialReadiness(tx, wrongOrigin)).blockers).toHaveLength(2);
      expect(JSON.stringify(saved)).not.toContain('synthetic-file');
    },
    true,
  );
});

test.skipIf(!dbUrl)(
  'eval create pins only trial connections and never resolves another organization',
  async () => {
    const { servers } = fixture();
    const save = async (org: string, name: string, use: string) => {
      const created = await servers.publicApi.inject({
        method: 'POST',
        url: `/v1/orgs/${org}/connections`,
        headers: { authorization: `Bearer malm_synthetic-${org === orgA ? 'a' : 'b'}` },
        payload: { id: uuid(), name, use, auth, destinations, credentials: { api_key: token } },
      });
      expect(created.statusCode).toBe(201);
      return connectionMetadataSchema.parse(created.json());
    };
    const createEval = (pinned: { id: string; name: string }) => {
      const config = hostedEvalConfigSchema.parse({
        ...fixtureConfig,
        name: 'Use check',
        evaluation_id: uuid(),
        source: { kind: 'npm', package: '@example/cli', version: '4.0.0' },
        interface: { kind: 'cli', command: 'example' },
        env: {
          ...fixtureConfig.env,
          EXAMPLE_TOKEN: {
            kind: 'connection',
            id: pinned.id,
            name: pinned.name,
            revision: 1,
            field: 'api_key',
          },
        },
      });
      return servers.publicApi.inject({
        method: 'POST',
        url: `/v1/orgs/${orgA}/evaluations`,
        headers,
        payload: { config },
      });
    };
    for (const use of ['model', 'sandbox']) {
      const refused = await createEval(await save(orgA, `use-${use}`, use));
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        error: {
          code: 'CONNECTION_USE_NOT_ALLOWED',
          message: `Connection use-${use} has use ${use}. eval.json may reference only trial connections.`,
          hint: 'Add a trial connection with malm connections add --use trial, reference it in eval.json, then rerun eval setup.',
        },
      });
    }
    expect((await createEval(await save(orgA, 'use-trial', 'trial'))).statusCode).toBe(201);
    const foreign = await createEval(await save(orgB, 'use-trial', 'trial'));
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ error: { code: 'CONNECTION_NOT_FOUND' } });
  },
);

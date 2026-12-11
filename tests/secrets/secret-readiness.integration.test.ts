import { expect, test } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { v4 as uuid } from 'uuid';
import { secretCreateSchema, secretMetadataSchema } from '@malm/contracts';
import { secrets } from '../../apps/api/src/evals/database/tables/secrets.ts';
import { config as fixtureConfig } from '../../apps/evals/src/execution/rerun.fixture.ts';
import { hostedEvalConfigSchema } from '@malm/eval-contracts';
import { attachSetupSecrets } from '../../apps/cli/src/api-client/secrets/setup.ts';
import { executionCredentialReadiness } from '../../apps/api/src/evals/executions/admission.ts';
import { inOrganization } from '../../apps/api/src/database/client.ts';
import { createSecret } from '../../apps/api/src/secrets/service.ts';

import { dbUrl } from '../support/disposable-postgres.fixture.ts';
import {
  useSecretSuite,
  orgA,
  orgB,
  destinations,
  auth,
  cipher,
  token,
  headers,
  fixture,
} from './secret-suite.fixture.ts';

useSecretSuite();

test.skipIf(!dbUrl)(
  'secret readiness requires authorized secrets; disable forbids new use',
  async () => {
    const { servers, runtime, origin } = fixture();
    const secretId = '00000000-0000-4000-8000-000000000001',
      secondId = '00000000-0000-4000-8000-000000000002',
      evaluation = uuid();
    const path = `/v1/orgs/${orgA}/secrets`;
    const create = await servers.publicApi.inject({
      method: 'POST',
      url: path,
      headers,
      payload: {
        id: secretId,
        name: 'example-worker',
        use: 'trial',
        auth,
        destinations,
        value: token,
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
            value: 'synthetic-other-secret',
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
          secret: 'another-target',
          id: secondId,
          revision: 1,
        },
        CLIENT_CONFIG: {
          secret: 'example-worker',
          id: secretId,
          revision: 1,
        },
        EXAMPLE_TOKEN: {
          secret: 'example-worker',
          id: secretId,
          revision: 1,
        },
      },
      settings: { repetitions: 1, concurrency: 1 },
    });
    const target = config.env?.['EXAMPLE_TOKEN'];
    expect.assert(target && 'secret' in target);
    expect.assert(config.env);
    config.env['EXAMPLE_TOKEN'] = { secret: target.secret };
    expect(
      await attachSetupSecrets(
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
          url: `${path}/${secretId}`,
          headers,
          payload: { expected_revision: 1 },
        })
      ).statusCode,
    ).toBe(200);
    expect(await blockers()).toStrictEqual([
      {
        code: 'SECRET_NOT_READY',
        message:
          'Secret example-worker is missing, changed, disabled or unauthorized. Select and authorize the intended secret with malm eval setup; no execution was submitted.',
      },
      {
        code: 'SECRET_NOT_READY',
        message:
          'Secret example-worker is missing, changed, disabled or unauthorized. Select and authorize the intended secret with malm eval setup; no execution was submitted.',
      },
    ]);
  },
);

test.skipIf(!dbUrl)(
  'observation admission refuses a missing, disabled or shared observer secret',
  async () => {
    const { runtime } = fixture();
    await inOrganization(
      runtime,
      { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
      async (tx) => {
        const observer = await createSecret(tx, {
          orgId: orgA,
          input: secretCreateSchema.parse({
            id: uuid(),
            name: 'mtest-linear-reader',
            use: 'trial',
            destinations: ['https://api.linear.app'],
            auth: { type: 'static' },
            value: 'synthetic-observation-token',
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
        const declaring = (read_secret: Record<string, unknown>) =>
          hostedEvalConfigSchema.parse({
            ...fixtureConfig,
            source: { kind: 'npm', package: '@example/cli', version: '1.0.0' },
            scenarios: fixtureConfig.scenarios.map((scenario, index) =>
              index === 0
                ? {
                    ...scenario,
                    observation: {
                      kind: 'linear_mtest_update',
                      read_secret,
                      allocations,
                    },
                  }
                : scenario,
            ),
          });
        const ready = declaring({
          secret: observer.name,
          id: observer.id,
          revision: observer.revision,
        });
        expect((await executionCredentialReadiness(tx, ready)).blockers).toStrictEqual([]);

        const unpinned = declaring({
          secret: observer.name,
        });
        expect((await executionCredentialReadiness(tx, unpinned)).blockers).toStrictEqual([
          {
            code: 'SECRET_REQUIRED',
            message: `Observer secret ${observer.name} is not synchronized. Select it with malm eval setup before execution.`,
          },
        ]);

        const shared = hostedEvalConfigSchema.parse({
          ...ready,
          interface: { kind: 'cli', command: 'example' },
          env: {
            ...ready.env,
            OBSERVER_TOKEN: {
              secret: observer.name,
              id: observer.id,
              revision: observer.revision,
            },
          },
        });
        expect((await executionCredentialReadiness(tx, shared)).blockers).toStrictEqual([
          {
            code: 'SECRET_CHANGED',
            message: `Observer secret ${observer.name} is missing, changed or inactive, or shares the agent credential. Select a separate active static Secret for https://api.linear.app with malm eval setup.`,
          },
        ]);

        await tx
          .update(secrets)
          .set({ status: 'disabled' })
          .where(and(eq(secrets.org_id, orgA), eq(secrets.id, observer.id)));
        expect((await executionCredentialReadiness(tx, ready)).blockers[0]?.code).toStrictEqual(
          'SECRET_CHANGED',
        );
      },
      true,
    );
  },
);

test.skipIf(!dbUrl)('one value for several variables, and destination checks', async () => {
  const { runtime } = fixture();
  await inOrganization(
    runtime,
    { actor: { kind: 'api-key', id: 'synthetic-a' }, org_id: orgA },
    async (tx) => {
      const input = secretCreateSchema.parse({
        id: uuid(),
        name: 'generic-file',
        use: 'trial',
        destinations,
        auth: { type: 'static' },
        value: '{"key":"synthetic-file"}\n',
      });
      const saved = await createSecret(tx, { orgId: orgA, input, cipher });
      const config = hostedEvalConfigSchema.parse({
        ...fixtureConfig,
        interface: { kind: 'cli', command: 'example' },
        source: { kind: 'npm', package: '@example/cli', version: '1.0.0' },
        env: {
          ...fixtureConfig.env,
          USER_NAME: {
            secret: saved.name,
            id: saved.id,
            revision: 1,
          },
          CLIENT_CONFIG: {
            secret: saved.name,
            id: saved.id,
            revision: 1,
          },
        },
      });
      expect((await executionCredentialReadiness(tx, config)).blockers).toStrictEqual([]);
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
  'eval create pins only trial secrets and never resolves another organization',
  async () => {
    const { servers } = fixture();
    const save = async (org: string, name: string, use: string) => {
      const created = await servers.publicApi.inject({
        method: 'POST',
        url: `/v1/orgs/${org}/secrets`,
        headers: { authorization: `Bearer malm_synthetic-${org === orgA ? 'a' : 'b'}` },
        payload: {
          id: uuid(),
          name,
          use,
          auth,
          destinations: use === 'trial' ? destinations : [],
          value: token,
        },
      });
      expect(created.statusCode).toBe(201);
      return secretMetadataSchema.parse(created.json());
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
            id: pinned.id,
            secret: pinned.name,
            revision: 1,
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
          code: 'SECRET_USE_NOT_ALLOWED',
          message: `Secret use-${use} has use ${use}. eval.json may reference only trial secrets.`,
          hint: 'Add a trial secret with malm secrets add --use trial, reference it in eval.json, then rerun eval setup.',
        },
      });
    }
    expect((await createEval(await save(orgA, 'use-trial', 'trial'))).statusCode).toBe(201);
    const foreign = await createEval(await save(orgB, 'use-trial', 'trial'));
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ error: { code: 'SECRET_NOT_FOUND' } });
  },
);

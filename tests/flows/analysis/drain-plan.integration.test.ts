import './drain-mocks.fixture.ts';
import { describe, expect, test } from 'vitest';
import { analysisExecutionSchema } from '@malm/eval-contracts';
import { parseJson } from '@malm/contracts';
import { drainServicesMissing, drainSuite, writeOutput } from './drain-suite.fixture.ts';
import { host, state } from './drain-host.fixture.ts';

/** The cluster as kubectl sees it: the server plan token and the Secrets created in the trial namespace. */
const cluster = { serverToken: '', live: new Array<string>(), argv: new Array<string>() };

const fakeKubectl = () =>
  host.kubectl.mockImplementation((_config, args) => {
    cluster.argv.push(args.join(' '));
    let input = '';
    const reply = async () => {
      // stdin is written right after kubectl starts, before it answers.
      await Promise.resolve();
      if (args.includes('get')) {
        return { stdout: Buffer.from(cluster.serverToken).toString('base64'), stderr: '' };
      }
      if (args.includes('create')) {
        cluster.live.push(input);
      }
      if (args.includes('delete')) {
        const selector = args.includes('-l');
        const name = args[4] ?? '';
        cluster.live = cluster.live.filter((secret) =>
          selector ? !secret.includes('"malm.dev/analysis-id"') : !secret.includes(`"${name}"`),
        );
      }
      return { stdout: '', stderr: '' };
    };
    return Object.assign(reply(), {
      child: {
        stdin: {
          end: (text: string) => {
            input = text;
          },
        },
      },
    });
  });

describe.skipIf(drainServicesMissing)('an analysis runs on the auth of its execution', () => {
  const drain = drainSuite();

  const analyse = async (plan: boolean) => {
    const seeded = await drain.seed();
    if (plan) {
      await drain.usePlan(seeded);
    }
    fakeKubectl();
    const placements: unknown[] = [];
    const mounted: unknown[] = [];
    host.runBoundedChild.mockImplementation(async (_config, input) => {
      state.childCalls++;
      const invocation = analysisExecutionSchema.parse(input.invocation);
      placements.push(invocation.placement.environment.plan_auth);
      mounted.push(...cluster.live.map((secret) => parseJson(secret)));
      await writeOutput(invocation, 'output', 'completed');
      return { code: 0, stdout: '{"ok":true}', stderr: '' };
    });
    const live = new AbortController();
    await expect(
      drain.run(seeded, await drain.claim(seeded), { signal: live.signal }),
    ).resolves.toBeUndefined();
    const row = await drain.readRow(seeded.analysisId);
    return {
      status: row.status,
      pod_plan_auth: placements,
      secrets_while_running: mounted,
      secrets_after: cluster.live,
      grant_plan_auth: await drain.grantPlanAuth(seeded),
      ids: {
        execution_id: seeded.fixture.execution,
        org_id: seeded.fixture.org,
        analysis_id: seeded.analysisId,
      },
    };
  };

  const analystSecret = (ids: { org_id: string; analysis_id: string }, token: string) => ({
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: `malm-analysis-plan-${ids.analysis_id}`,
      namespace: 'malm-rehearsal',
      labels: {
        'app.kubernetes.io/managed-by': 'malm-controller',
        'malm.dev/analysis-id': ids.analysis_id,
        'malm.dev/org-id': ids.org_id,
      },
    },
    type: 'Opaque',
    data: { 'oauth-token': Buffer.from(token).toString('base64') },
  });

  test('a Claude analyst of a plan execution mounts its own copy of the current server plan token', async () => {
    const tokens = [`sk-ant-oat01-${'a'.repeat(40)}`, `sk-ant-oat01-${'b'.repeat(40)}`];
    // A controller that stopped mid-analysis left a copy; this controller's first copy sweeps it.
    cluster.live = [JSON.stringify(analystSecret({ org_id: '-', analysis_id: 'left' }, 'stale'))];
    const results = [];
    for (const token of tokens) {
      // A new `malm ai-providers add claude-plan` replaces the server token between analyses.
      cluster.serverToken = token;
      results.push(await analyse(true));
    }
    expect(results).toStrictEqual(
      results.map(({ ids }, index) => ({
        status: 'completed',
        pod_plan_auth: [{ ...ids, plans: ['claude-plan'] }],
        secrets_while_running: [analystSecret(ids, tokens[index] ?? '')],
        secrets_after: [],
        grant_plan_auth: [true],
        ids,
      })),
    );
    // kubectl reads the server Secret from the release namespace; no token is ever in its argv.
    expect(cluster.argv).toContain(
      '-n malm get secret malm-claude-plan -o jsonpath={.data.oauth-token}',
    );
    expect(
      cluster.argv.filter((argv) => tokens.some((token) => argv.includes(token))),
    ).toStrictEqual([]);
  });

  test('a failed plan analyst leaves no copy of the token behind', async () => {
    cluster.serverToken = `sk-ant-oat01-${'c'.repeat(40)}`;
    const seeded = await drain.seed();
    await drain.usePlan(seeded);
    fakeKubectl();
    const mounted: string[][] = [];
    host.runBoundedChild.mockImplementation(() => {
      mounted.push([...cluster.live]);
      return Promise.reject(new Error('The analyst pod failed.'));
    });
    await drain
      .run(seeded, await drain.claim(seeded), { signal: new AbortController().signal })
      .catch(() => undefined);
    expect({
      mounted: mounted.map((secrets) => secrets.length),
      after: cluster.live,
    }).toStrictEqual({ mounted: [1], after: [] });
  });

  test('an analyst of a key execution gets no plan Secret and a key grant', async () => {
    cluster.argv = [];
    const result = await analyse(false);
    expect(result).toStrictEqual({
      status: 'completed',
      pod_plan_auth: [undefined],
      secrets_while_running: [],
      secrets_after: [],
      grant_plan_auth: [null],
      ids: result.ids,
    });
    expect(cluster.argv).toStrictEqual([]);
  });
});

import { v4 as randomUUID } from 'uuid';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import {
  automaticJudgmentStateSchema,
  runRecordSchema,
  type EvalRequirement,
} from '@malm/eval-contracts';
import { createJudgeFixture, writeReviewFixtureJson } from '../../review/review.fixture.ts';
import { createAutomaticJudgeCoordinator } from '../../review/automatic/coordinate-run.ts';
import { readTrialRecords, saveTrialRecord } from '../../storage/trial-storage.ts';
import { readGradingEvidence } from '../../evidence/read-grade-evidence.ts';
import { gradeTrial } from '../grade-trial.ts';
import { frozenChecksSchema } from './frozen-checks.schema.ts';

/** Freeze a completed trial's checks through the automatic review queue, as the controller does. */
const freeze = async (
  requirements: EvalRequirement[],
  writeEvidence: (harbor: string) => Promise<void>,
) => {
  const home = await mkdtemp(join(tmpdir(), 'independent-freeze-'));
  vi.stubEnv('MALM_HOME', home);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
  const fixture = await createJudgeFixture(home);
  const config = structuredClone(fixture.config);
  const scenario = config.scenarios[0];
  expect.assert(scenario);
  scenario.expectations = [];
  scenario.requirements = requirements;
  const record = runRecordSchema.parse({
    ...fixture.run,
    config,
    grading_policy: 'independent-v1',
    status: 'running',
  });
  await writeReviewFixtureJson(fixture.directory, 'execution.json', record);
  const trial = (await readTrialRecords(fixture.directory))[0];
  expect.assert(trial?.harbor_directory);
  trial.harbor_trial_id = randomUUID();
  trial.status = 'completed';
  await saveTrialRecord(fixture.directory, trial);
  await writeEvidence(trial.harbor_directory);
  const coordinator = createAutomaticJudgeCoordinator({
    run: { directory: fixture.directory, record },
    concurrency: 2,
    environment: { JUDGE_TEST_KEY: 'fixture-only' },
    capture: () => Promise.resolve(),
  });
  await coordinator.handleRequest(
    {
      event: 'task_evidence_ready',
      harbor_trial_id: trial.harbor_trial_id,
      timestamp: new Date().toISOString(),
      outcome: 'completed',
      step_result: { step_name: 'task' },
    },
    randomUUID(),
  );
  expect(await coordinator.settle()).toStrictEqual([]);
  const state = automaticJudgmentStateSchema.parse(
    parseJson(
      await readFile(
        join(
          fixture.directory,
          'judgments',
          trial.trial_id,
          'executions',
          trial.harbor_trial_id,
          'state.json',
        ),
        'utf8',
      ),
    ),
  );
  expect.assert(state.checks && state.snapshot);
  const body = await readFile(join(fixture.directory, state.checks.path), 'utf8');
  return {
    raw: gradeTrial(
      record.execution_id,
      trial.trial_id,
      scenario,
      await readGradingEvidence(fixture.directory, record, trial),
    ),
    body,
    frozen: frozenChecksSchema.parse(parseJson(body)),
    manifest: await readFile(join(fixture.directory, state.snapshot.path, 'manifest.json'), 'utf8'),
  };
};

test('frozen checks preserve input, output and correlation truth through redaction', async () => {
  const { raw, body, frozen, manifest } = await freeze(
    [
      {
        id: 'first-page',
        kind: 'mcp',
        match: {
          tool: 'list',
          arguments: [{ kind: 'equals', path: ['next_token'], value: 'page-one-cursor' }],
        },
        expect: {
          success: true,
          output: [{ kind: 'equals', path: ['next_token'], value: 'page-two-cursor' }],
        },
      },
      {
        id: 'next-page',
        kind: 'mcp',
        match: {
          tool: 'continue',
          arguments: [
            {
              kind: 'same-as',
              path: ['next_token'],
              requirement_id: 'first-page',
              from: 'output',
              from_path: ['next_token'],
            },
          ],
        },
        expect: { success: true },
      },
      {
        id: 'wrong-correlation',
        kind: 'mcp',
        match: {
          tool: 'wrong',
          arguments: [
            {
              kind: 'same-as',
              path: ['next_token'],
              requirement_id: 'first-page',
              from: 'output',
              from_path: ['next_token'],
            },
          ],
        },
        expect: { success: true },
      },
      {
        id: 'wrong-output',
        kind: 'mcp',
        match: { tool: 'continue' },
        expect: { output: [{ kind: 'equals', path: ['status'], value: 'paid' }] },
      },
    ],
    (harbor) =>
      writeReviewFixtureJson(harbor, 'steps/task/agent/trajectory.json', {
        schema_version: 'ATIF-v1.5',
        session_id: 'redaction-truth',
        steps: ['list', 'continue', 'wrong'].map((tool, index) => ({
          step_id: index,
          source: 'agent',
          tool_calls: [
            {
              tool_call_id: tool,
              function_name: `mcp__invoices__${tool}`,
              arguments: {
                next_token: ['page-one-cursor', 'page-two-cursor', 'wrong-cursor'][index],
              },
            },
          ],
          observation: {
            results: [
              {
                source_call_id: tool,
                extra: {
                  tool_result_metadata: {
                    raw_tool_result: {
                      content: JSON.stringify({ next_token: 'page-two-cursor', status: 'unpaid' }),
                      is_error: false,
                    },
                  },
                },
              },
            ],
          },
        })),
      }),
  );
  const expected = ['pass', 'pass', 'fail', 'fail'];
  expect(raw.grade.checks.findings.map((entry) => entry.verdict)).toStrictEqual(expected);
  expect(frozen.checks.findings.map((entry) => entry.verdict)).toStrictEqual(expected);
  expect.assert(body.includes('[REDACTED]'));
  expect.assert(!body.includes('"next_token": "page-two-cursor"'));
  expect.assert(manifest.includes('"original_sha256"'));
});

const workspace = {
  source: '/workspace',
  destination: 'artifacts/workspace',
  type: 'directory',
  status: 'ok',
  service: null,
};

/** Freeze one required file for a trial whose agent left the working directory empty. */
const freezeEmptyWorkspace = async (collection: object[]) => {
  const { frozen } = await freeze(
    [
      {
        id: 'report',
        kind: 'file',
        path: 'providers.md',
        expect: { exists: true, nonempty: true },
      },
    ],
    async (harbor) => {
      await writeReviewFixtureJson(harbor, 'steps/task/artifacts/manifest.json', collection);
      await mkdir(join(harbor, 'steps/task/artifacts/workspace'), { recursive: true });
    },
  );
  const [finding] = frozen.checks.findings;
  expect.assert(finding);
  return { observation: finding.observation, verdict: finding.verdict };
};

test('a required file in a collected but empty workspace grades fail', async () => {
  expect(await freezeEmptyWorkspace([workspace])).toStrictEqual({
    observation: { path: 'providers.md', exists: false, bytes: null, sha256: null },
    verdict: 'fail',
  });
});

test.each<[string, object[]]>([
  ['the workspace collection failed', [{ ...workspace, status: 'failed' }]],
  ['the workspace collection was skipped', [{ ...workspace, status: 'skipped' }]],
  ['the workspace was not collected', []],
])('an empty workspace copy stays unknown when %s', async (_name, collection) => {
  expect(await freezeEmptyWorkspace(collection)).toStrictEqual({
    observation: { path: 'providers.md', exists: null, bytes: null, sha256: null },
    verdict: 'ungradable',
  });
});

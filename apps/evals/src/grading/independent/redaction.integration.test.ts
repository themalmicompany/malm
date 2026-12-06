import { v4 as randomUUID } from 'uuid';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { parseJson } from '@malm/contracts';
import { automaticJudgmentStateSchema, runRecordSchema } from '@malm/eval-contracts';
import { createJudgeFixture, writeReviewFixtureJson } from '../../review/review.fixture.ts';
import { createAutomaticJudgeCoordinator } from '../../review/automatic/coordinate-run.ts';
import { readTrialRecords, saveTrialRecord } from '../../storage/trial-storage.ts';
import { readGradingEvidence } from '../../evidence/read-grade-evidence.ts';
import { gradeTrial } from '../grade-trial.ts';
import { frozenChecksSchema } from './frozen-checks.schema.ts';

test('frozen checks preserve input, output and correlation truth through redaction', async () => {
  const home = await mkdtemp(join(tmpdir(), 'independent-redaction-'));
  vi.stubEnv('MALM_HOME', home);
  let coordinator: ReturnType<typeof createAutomaticJudgeCoordinator> | undefined;
  try {
    const fixture = await createJudgeFixture(home);
    const config = structuredClone(fixture.config);
    const scenario = config.scenarios[0];
    expect.assert(scenario);
    scenario.expectations = [];
    scenario.requirements = [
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
    ];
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
    await writeReviewFixtureJson(trial.harbor_directory, 'steps/task/agent/trajectory.json', {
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
    });
    const raw = gradeTrial(
      record.execution_id,
      trial.trial_id,
      scenario,
      await readGradingEvidence(fixture.directory, record, trial),
    );
    const expected = ['pass', 'pass', 'fail', 'fail'];
    expect(raw.grade.checks.findings.map((entry) => entry.verdict)).toStrictEqual(expected);
    coordinator = createAutomaticJudgeCoordinator({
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
    const frozen = frozenChecksSchema.parse(parseJson(body));
    expect(frozen.checks.findings.map((entry) => entry.verdict)).toStrictEqual(expected);
    expect.assert(body.includes('[REDACTED]'));
    expect.assert(!body.includes('"next_token": "page-two-cursor"'));
    const manifest = await readFile(
      join(fixture.directory, state.snapshot.path, 'manifest.json'),
      'utf8',
    );
    expect.assert(manifest.includes('"original_sha256"'));
  } finally {
    await coordinator?.settle();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

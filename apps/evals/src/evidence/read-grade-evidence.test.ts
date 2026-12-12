import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  evalConfigSchema,
  preparedEvalCandidateSchema,
  runRecordSchema,
  trialAt,
  trialRecordSchema,
  type TrialRecord,
} from '@malm/eval-contracts';
import { readGradingEvidence } from './read-grade-evidence.ts';
import { gradeTrial } from '../grading/grade-trial.ts';

const executionId = '88888888-8888-4888-8888-888888888888';
const harborTrialId = '66666666-6666-4666-8666-666666666666';

const config = evalConfigSchema.parse({
  name: 'Local server semver pass fixture',
  evaluation_id: 'semver-pass',
  company: {
    id: 'malm',
    name: 'Malm',
    logo_url: 'https://example.com/logo.png',
    product: { id: 'malm', name: 'Malm' },
  },
  source: { kind: 'npm', package: 'semver', version: '7.8.6' },
  interface: { kind: 'cli', command: 'semver', readiness_args: ['1.2.3'] },
  agents: [
    {
      kind: 'claude',
      model: 'claude-sonnet-5-5',
      auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
    },
  ],
  env: { ANTHROPIC_API_KEY: { kind: 'env', from_env: 'ANTHROPIC_API_KEY' } },
  settings: { concurrency: 1, repetitions: 1 },
  scenarios: [
    {
      id: 'call-semver',
      prompt: 'Run exactly `semver 1.2.3` from the working directory.',
      requirements: [
        {
          id: 'fixture-output',
          kind: 'cli',
          match: { any_of: [{ prefix: ['semver', '1.2.3'] }] },
          expect: { exit_code: 0, output_contains: ['1.2.3'] },
        },
      ],
    },
  ],
});

const identity = trialAt(executionId, config, 0);
const trialId = identity.trial_id;

const candidate = preparedEvalCandidateSchema.parse({
  kind: 'cli',
  identity: { name: 'semver', version: '7.8.6' },
  inspection: { kind: 'cli', command: 'semver' },
  command: 'semver',
  args: [],
  runtime: {
    kind: 'docker',
    image: 'prepared-semver',
    image_id: `sha256:${'a'.repeat(64)}`,
    platform: 'linux/amd64',
    agent_installations: ['claude@2.1.308'],
    working_directory: '/workspace',
    cli_recorder: {
      protocol: 'cli_recorder_v1',
      commands: ['semver'],
      script_sha256: 'b'.repeat(64),
      base_image_id: `sha256:${'c'.repeat(64)}`,
    },
  },
});

/** The task handoff the Python launcher records for one Bash call; not a proposal. */
const trajectory = (command: string, output: string) => ({
  schema_version: 'ATIF-v1.5',
  session_id: harborTrialId,
  steps: [
    {
      step_id: 0,
      source: 'agent',
      tool_calls: [{ tool_call_id: 'bash-1', function_name: 'Bash', arguments: { command } }],
      observation: {
        results: [
          {
            source_call_id: 'bash-1',
            content: output,
            extra: {
              tool_result_is_error: false,
              tool_result_metadata: {
                tool_use_result: {
                  stdout: output,
                  stderr: '',
                  exitCode: 0,
                  interrupted: false,
                },
              },
            },
          },
        ],
      },
    },
  ],
});

const fixture = async (options: {
  recorder: 'files' | 'empty' | 'missing';
  status?: 'failed' | 'completed';
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'malm-grade-evidence-'));
  const harbor = join(
    directory,
    'trials',
    trialId,
    'attempts',
    '1',
    'evidence',
    'harbor',
    `${trialId}__a1`,
  );
  const agent = join(harbor, 'steps/task/agent');
  await mkdir(agent, { recursive: true });
  await writeFile(
    join(agent, 'trajectory.json'),
    JSON.stringify(trajectory('semver 1.2.3', '1.2.3\n')),
  );
  if (options.recorder !== 'missing') {
    const invocations = join(agent, 'cli-invocations');
    await mkdir(invocations, { recursive: true });
    if (options.recorder === 'files') {
      const id = '77777777-7777-4777-8777-777777777777';
      await writeFile(
        join(invocations, `${id}.json`),
        JSON.stringify({
          id,
          command: ['semver', '1.2.3'],
          cwd: '/workspace',
          started_at: '2026-12-05T01:50:00.000Z',
          ordering: { started: 1, completed: 2 },
          pid: 42,
          finished_at: '2026-12-05T01:50:01.000Z',
          exit_code: 0,
          signal: null,
          error: null,
        }),
      );
      await writeFile(join(invocations, `${id}.stdout`), '1.2.3\n');
      await writeFile(join(invocations, `${id}.stderr`), '');
    }
  }
  const run = runRecordSchema.parse({
    execution_id: executionId,
    evaluation_id: config.evaluation_id,
    status: options.status === 'completed' ? 'completed' : 'failed',
    created_at: '2026-12-05T01:49:00.000Z',
    finished_at: '2026-12-05T01:54:00.000Z',
    config,
    grading_policy: 'independent-v1',
    candidate,
    harbor_directory: join(directory, 'harbor'),
  });
  const trial: TrialRecord = trialRecordSchema.parse({
    ...identity,
    status: options.status ?? 'failed',
    started_at: '2026-12-05T01:50:00.000Z',
    finished_at: '2026-12-05T01:53:00.000Z',
    reason: 'The runtime recorded an execution exception.',
    harbor_trial_id: harborTrialId,
    harbor_directory: harbor,
  });
  return { directory, run, trial, agent };
};

const scenario = config.scenarios[0];
if (!scenario) {
  throw new Error('The fixture scenario is missing.');
}

test('a failed trial falls back to retained shell calls when no recorder invocation exists', async () => {
  const { directory, run, trial } = await fixture({ recorder: 'empty' });
  try {
    const observations = await readGradingEvidence(directory, run, trial);
    expect(observations.cli.map((call) => call.shell_call_id)).toStrictEqual(['bash-1']);
    expect(gradeTrial(executionId, trialId, scenario, observations).result).toStrictEqual('passed');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('retained recorder invocations replace shell-derived calls', async () => {
  const { directory, run, trial } = await fixture({ recorder: 'files' });
  try {
    const observations = await readGradingEvidence(directory, run, trial);
    expect(observations.cli.map((call) => call.source)).toStrictEqual(['recorder']);
    expect(observations.cli.map((call) => call.command)).toStrictEqual([['semver', '1.2.3']]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a completed trial never grades a shadowed command from its shell trajectory', async () => {
  const { directory, run, trial } = await fixture({ recorder: 'empty', status: 'completed' });
  try {
    const observations = await readGradingEvidence(directory, run, trial);
    expect(observations.cli).toStrictEqual([]);
    expect(observations.call_coverage).toStrictEqual('complete');
    expect(gradeTrial(executionId, trialId, scenario, observations).result).toStrictEqual('failed');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a completed trial fails closed when the recorder directory is missing', async () => {
  const { directory, run, trial } = await fixture({ recorder: 'missing', status: 'completed' });
  try {
    await expect(readGradingEvidence(directory, run, trial)).rejects.toThrow(
      /CLI_RECORDER_EVIDENCE_MISSING/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  gradeSchema,
  evalConfigSchema,
  evaluationResultsArtifactSchema,
  preparedEvalCandidateSchema,
  runRecordSchema,
  trialRecordSchema,
  type EvalAuthMethod,
  type RunError,
  type TrialRecord,
} from '@malm/eval-contracts';
import { readResults } from '../read-results.ts';
import { saveGrade } from '../../storage/grade-storage.ts';
import { saveRunRecord } from '../../storage/execution-storage.ts';
import { saveTrialRecord } from '../../storage/trial-storage.ts';
import { evalErrors } from '../../execution/errors.ts';
import { selectPlanInterruptionFailure } from '../../execution/plan-interruption-failure.ts';
import { renderHtmlReport } from '../html/render-html-report.ts';
import { renderTrialDetails } from '../html/components/render-trial-details.ts';
import { interruptionFixturesSchema } from './interruption.schema.ts';

const fixtures = join(import.meta.dirname, '../../../../../fixtures/results-interruptions');
const retainedArtifact = join(fixtures, 'retained-api-key-results.json');
const scenarioId = 'call-the-fixture';
const trialId = 'scenario-0-coding-agent-0-repeat-1';

type Variant =
  | 'quota'
  | 'revoked'
  | 'cancelled'
  | 'plan-completed'
  | 'api-key-completed'
  | 'api-key-quota'
  | 'unrelated'
  | 'prose-only'
  | 'retried-then-unrelated'
  | 'model-unavailable'
  | 'api-key-model-unavailable'
  | 'non-model-400';

const fixtureKey = (variant: Variant) =>
  variant === 'api-key-quota'
    ? 'quota'
    : variant === 'api-key-model-unavailable'
      ? 'model-unavailable'
      : variant;

const loadCase = async (variant: Variant) => {
  const source = await readFile(join(fixtures, 'cases.json'), 'utf8');
  return interruptionFixturesSchema.parse(JSON.parse(source))[fixtureKey(variant)];
};

const trialStatus = (variant: Variant) =>
  variant === 'cancelled' ? 'cancelled' : variant.endsWith('completed') ? 'completed' : 'failed';

const authMethod = (variant: Variant): EvalAuthMethod =>
  variant === 'api-key-completed' ||
  variant === 'api-key-quota' ||
  variant === 'api-key-model-unavailable'
    ? 'api-key'
    : 'chatgpt-plan';

const executionIdFor = (variant: Variant) => `eval-interruption-${variant}`;

const expectedFailure = (variant: Variant, executionId: string): RunError | undefined =>
  variant === 'quota'
    ? evalErrors.planUsageLimit(executionId)
    : variant === 'revoked'
      ? evalErrors.planSessionInvalid(executionId)
      : variant === 'model-unavailable'
        ? evalErrors.planModelUnavailable(executionId)
        : variant === 'cancelled'
          ? evalErrors.cancelled('execution', executionId)
          : undefined;

const loadConfig = async () => {
  const source = await readFile(
    join(import.meta.dirname, '../../../../../fixtures/local-eval-run/pass/eval.json'),
    'utf8',
  );
  return evalConfigSchema.parse(JSON.parse(source));
};

const harbourTrialIds: Record<Variant, string> = {
  quota: '00000000-0000-4000-8000-000000000201',
  revoked: '00000000-0000-4000-8000-000000000202',
  cancelled: '00000000-0000-4000-8000-000000000203',
  'plan-completed': '00000000-0000-4000-8000-000000000204',
  'api-key-completed': '00000000-0000-4000-8000-000000000205',
  'api-key-quota': '00000000-0000-4000-8000-000000000206',
  unrelated: '00000000-0000-4000-8000-000000000207',
  'prose-only': '00000000-0000-4000-8000-000000000208',
  'retried-then-unrelated': '00000000-0000-4000-8000-000000000209',
  'model-unavailable': '00000000-0000-4000-8000-000000000210',
  'api-key-model-unavailable': '00000000-0000-4000-8000-000000000210',
  'non-model-400': '00000000-0000-4000-8000-000000000211',
};

const harbourTrialId = (variant: Variant) => harbourTrialIds[variant];

const writeTrial = async (
  root: string,
  executionId: string,
  variant: Variant,
  id = trialId,
): Promise<TrialRecord> => {
  const harborDirectory = join(root, 'evidence/harbor', `${id}__a1`);
  const agentDirectory = join(harborDirectory, 'steps/task/agent');
  const fixture = await loadCase(variant);
  if (!fixture) {
    throw new Error(`Missing ${variant} interruption fixture.`);
  }
  await mkdir(agentDirectory, { recursive: true });
  await writeFile(
    join(harborDirectory, 'result.json'),
    `${JSON.stringify(fixture.result, null, 2)}\n`,
  );
  await writeFile(
    join(agentDirectory, 'codex.txt'),
    fixture.codex.map((line) => `${line}\n`).join(''),
  );
  const trial = trialRecordSchema.parse({
    trial_id: id,
    execution_id: executionId,
    attempt: 1,
    scenario_id: scenarioId,
    coding_agent_index: 0,
    repetition: 1,
    status: trialStatus(variant),
    started_at: '2026-11-25T10:00:00.000Z',
    finished_at: '2026-11-25T10:00:30.000Z',
    harbor_trial_id: harbourTrialId(variant),
    harbor_directory: harborDirectory,
    observed_coding_agent_version: 'codex 0.164.0',
    ...(variant === 'cancelled'
      ? { reason: 'Evaluation was cancelled before the trial could finish.' }
      : {}),
  });
  await saveTrialRecord(root, trial);
  return trial;
};

const writeExecution = async (root: string, variant: Variant) => {
  const config = await loadConfig();
  const executionId = executionIdFor(variant);
  const trial = await writeTrial(root, executionId, variant);
  await saveRunRecord(
    join(root, 'execution.json'),
    runRecordSchema.parse({
      execution_id: executionId,
      evaluation_id: config.evaluation_id,
      status:
        variant === 'cancelled'
          ? 'cancelled'
          : variant.endsWith('completed')
            ? 'completed'
            : 'failed',
      created_at: '2026-11-25T10:00:00.000Z',
      finished_at: '2026-11-25T10:00:30.000Z',
      config,
      auth_method: authMethod(variant),
      grading_policy: 'independent-v1',
      candidate: preparedEvalCandidateSchema.parse({
        kind: 'cli',
        identity: { name: 'malm-local-fixture', version: '1.0.0' },
        inspection: { kind: 'cli', command: 'malm-local-fixture' },
        source: config.source,
        runtime: {
          kind: 'docker',
          image: 'malm-eval:test',
          image_id: `sha256:${'b'.repeat(64)}`,
          platform: 'linux/amd64',
          agent_installations: ['codex 0.164.0'],
          working_directory: '/workspace',
        },
        command: 'malm-local-fixture',
        args: [],
      }),
      harbor_directory: join(root, 'evidence/harbor'),
    }),
  );
  if (variant.endsWith('completed')) {
    await saveGrade(
      root,
      gradeSchema.parse({
        grade_id: '00000000-0000-4000-8000-000000000301',
        execution_id: executionId,
        trial_id: trialId,
        created_at: '2026-11-25T10:00:40.000Z',
        grader: { name: 'synthetic-checks', version: '1' },
        grading_policy: 'independent-v1',
        basis: {
          task_execution_id: harbourTrialId(variant),
          task_outcome: 'completed',
          evidence: null,
          checks: null,
        },
        checks: {
          requirements: config.scenarios[0]?.requirements ?? [],
          findings: [
            {
              requirement_id: 'fixture-output',
              verdict: 'pass',
              observation: { exit_code: 0, output: 'ok' },
              explanation: 'The recorded command completed successfully.',
              evidence: [{ path: 'evidence/harbor/result.json' }],
            },
          ],
        },
        reviews: [],
        limitations: [],
      }),
    );
  }
  return { config, executionId, trial };
};

const readVariant = async (variant: Variant) => {
  const root = await mkdtemp(join(tmpdir(), `malm-interruption-${variant}-`));
  try {
    const { config, executionId, trial } = await writeExecution(root, variant);
    const results = await readResults(config.evaluation_id, { execution_id: executionId }, root);
    return { root, results, executionId, trial };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
};

const evidenceSummary = (variant: Variant) => {
  const harborDirectory = `evidence/harbor/${trialId}__a1`;
  const quotaLike = variant === 'quota' || variant === 'api-key-quota';
  const completed = variant === 'plan-completed' || variant === 'api-key-completed';
  const nonZero = !quotaLike && !completed && variant !== 'cancelled';
  const harborFailure = quotaLike
    ? {
        exception_type: 'ApiUsageLimitError',
        exception_message:
          'Command failed (exit 1): codex exec --json --dangerously-bypass-approvals-and-sandbox -- "SENTINEL_PROMPT"',
      }
    : nonZero
      ? {
          exception_type: 'NonZeroAgentExitCodeError',
          exception_message:
            'The agent exited with an error. Inspect the linked runtime result and agent logs for the provider, model or runtime error before retrying.',
        }
      : null;
  const usage = quotaLike
    ? { input_tokens: 101, cache_tokens: 303, output_tokens: 202, cost_usd: 0 }
    : variant === 'revoked'
      ? { input_tokens: 111, cache_tokens: 333, output_tokens: 222, cost_usd: 0 }
      : variant === 'cancelled'
        ? { input_tokens: 121, cache_tokens: 343, output_tokens: 232, cost_usd: 0 }
        : variant === 'plan-completed'
          ? { input_tokens: 141, cache_tokens: 363, output_tokens: 252, cost_usd: 0 }
          : variant === 'api-key-completed'
            ? { input_tokens: 151, cache_tokens: 373, output_tokens: 262, cost_usd: 1.2345 }
            : variant === 'unrelated'
              ? { input_tokens: 161, cache_tokens: 383, output_tokens: 272, cost_usd: 0 }
              : variant === 'prose-only'
                ? { input_tokens: 171, cache_tokens: 393, output_tokens: 282, cost_usd: 0 }
                : variant === 'retried-then-unrelated'
                  ? { input_tokens: 181, cache_tokens: 403, output_tokens: 292, cost_usd: 0 }
                  : variant === 'model-unavailable' || variant === 'api-key-model-unavailable'
                    ? { input_tokens: 191, cache_tokens: 413, output_tokens: 302, cost_usd: 0 }
                    : { input_tokens: 201, cache_tokens: 423, output_tokens: 312, cost_usd: 0 };
  return {
    preparation: null,
    harbor: {
      status: 'available',
      result: `${harborDirectory}/result.json`,
      reason: null,
      failure: harborFailure,
      task_history: {
        status: 'unavailable',
        path: `${harborDirectory}/steps/task/agent/trajectory.json`,
        reason: 'missing',
      },
      warnings: [
        'Supporting task history is missing. Any saved grade has not been recalculated. Restore the linked evidence or explicitly regrade to reassess the available evidence.',
      ],
      steps: {
        task: {
          started_at: '2026-11-25T10:00:01.000Z',
          finished_at: '2026-11-25T10:00:29.000Z',
          duration_seconds: 28,
          usage,
          failure: harborFailure,
        },
        debrief: null,
      },
      references: {
        result: `${harborDirectory}/result.json`,
        taskTrajectory: `${harborDirectory}/steps/task/agent/trajectory.json`,
        debriefTrajectory: `${harborDirectory}/steps/debrief/agent/trajectory.json`,
        taskArtifacts: `${harborDirectory}/steps/task/artifacts/manifest.json`,
        debriefArtifacts: `${harborDirectory}/steps/debrief/artifacts/manifest.json`,
        taskAgentDirectory: `${harborDirectory}/steps/task/agent`,
        preparationLog: `${harborDirectory}/steps/task/agent/scenario-preparation.log`,
        debriefAgentDirectory: `${harborDirectory}/steps/debrief/agent`,
        diagnostics: `${harborDirectory}/trial.log`,
      },
      coverage: { taskArtifacts: 'unavailable', debriefArtifacts: 'unavailable' },
      artifacts: [
        {
          status: 'unavailable',
          path: `${harborDirectory}/steps/task/artifacts/manifest.json`,
          reason: 'missing',
        },
        {
          status: 'unavailable',
          path: `${harborDirectory}/steps/debrief/artifacts/manifest.json`,
          reason: 'missing',
        },
      ],
    },
    debrief: {
      status: 'unavailable',
      reference: { path: `${harborDirectory}/steps/debrief/agent/trajectory.json` },
      reason: 'Debrief conversation is missing.',
    },
  };
};

test.each([
  ['quota', 'EVAL_PLAN_USAGE_LIMIT'],
  ['revoked', 'EVAL_PLAN_SESSION_INVALID'],
  ['model-unavailable', 'EVAL_PLAN_MODEL_UNAVAILABLE'],
] as const)(
  '%s plan interruption stays an execution error, not a target failure',
  async (variant, code) => {
    const { root, results, executionId } = await readVariant(variant);
    try {
      const execution = results.executions[0];
      const entry = execution?.trials[0];
      expect.assert(execution && entry);
      expect({
        status: execution.status,
        auth_method: entry.auth_method,
        execution_status: entry.trial.status,
        result: entry.result,
        grade_status: entry.grade_status,
        interruption: entry.interruption,
        evidence: entry.evidence,
        summary: execution.summary,
      }).toStrictEqual({
        status: 'failed',
        auth_method: 'chatgpt-plan',
        execution_status: 'failed',
        result: 'error',
        grade_status: 'unavailable',
        interruption: expectedFailure(variant, executionId),
        evidence: evidenceSummary(variant),
        summary: {
          passed: 0,
          failed: 0,
          ungradable: 0,
          errors: 1,
          not_graded: 0,
          total: 1,
          graded: 0,
          pass_rate: null,
          coverage: 0,
        },
      });
      expect(entry.interruption?.code).toStrictEqual(code);
      const retained = await readFile(
        join(root, `evidence/harbor/${trialId}__a1/result.json`),
        'utf8',
      );
      expect(retained).toContain(
        variant === 'quota'
          ? 'SENTINEL_QUOTA_OUTPUT'
          : variant === 'revoked'
            ? 'SENTINEL_REVOKED_OUTPUT'
            : 'model_not_in_accessible_catalog',
      );
      if (variant === 'model-unavailable') {
        const recorded = await readFile(
          join(root, `evidence/harbor/${trialId}__a1/steps/task/agent/codex.txt`),
          'utf8',
        );
        expect(recorded).toContain('model_not_in_accessible_catalog');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each([
  'api-key-quota',
  'api-key-model-unavailable',
  'unrelated',
  'prose-only',
  'retried-then-unrelated',
  'non-model-400',
] as const)('%s failed trial keeps its provider failure and no interruption', async (variant) => {
  const { root, results } = await readVariant(variant);
  try {
    const execution = results.executions[0];
    const entry = execution?.trials[0];
    expect.assert(execution && entry);
    expect({
      auth_method: entry.auth_method,
      result: entry.result,
      interruption: entry.interruption,
      failure: execution.failure,
      summary: execution.summary,
    }).toStrictEqual({
      auth_method: authMethod(variant),
      result: 'error',
      interruption: null,
      failure: null,
      summary: {
        passed: 0,
        failed: 0,
        ungradable: 0,
        errors: 1,
        not_graded: 0,
        total: 1,
        graded: 0,
        pass_rate: null,
        coverage: 0,
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('cancelled stays cancelled and ungraded without an interruption code', async () => {
  const { root, results } = await readVariant('cancelled');
  try {
    const execution = results.executions[0];
    const entry = execution?.trials[0];
    expect.assert(execution && entry);
    expect({
      status: execution.status,
      result: entry.result,
      execution_status: entry.trial.status,
      interruption: entry.interruption,
      summary: execution.summary,
    }).toStrictEqual({
      status: 'cancelled',
      result: 'not_graded',
      execution_status: 'cancelled',
      interruption: null,
      summary: {
        passed: 0,
        failed: 0,
        ungradable: 0,
        errors: 0,
        not_graded: 1,
        total: 1,
        graded: 0,
        pass_rate: null,
        coverage: 0,
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ['plan-completed', 'chatgpt-plan', 141, 252, 363, 0],
  ['api-key-completed', 'api-key', 151, 262, 373, 1.2345],
] as const)(
  '%s keeps its completed grade and measured usage',
  async (variant, method, input, output, cache, cost) => {
    const { root, results } = await readVariant(variant);
    try {
      const execution = results.executions[0];
      const entry = execution?.trials[0];
      expect.assert(execution && entry);
      expect({
        status: execution.status,
        auth_method: entry.auth_method,
        result: entry.result,
        interruption: entry.interruption,
        usage: 'steps' in entry.evidence.harbor ? entry.evidence.harbor.steps.task?.usage : null,
        summary: execution.summary,
      }).toStrictEqual({
        status: 'completed',
        auth_method: method,
        result: 'passed',
        interruption: null,
        usage: { input_tokens: input, output_tokens: output, cache_tokens: cache, cost_usd: cost },
        summary: {
          passed: 1,
          failed: 0,
          ungradable: 0,
          errors: 0,
          not_graded: 0,
          total: 1,
          graded: 1,
          pass_rate: 100,
          coverage: 100,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test('the report names the plan auth source, omits plan cost and shows the interruption hint', async () => {
  const quota = await readVariant('quota');
  const plan = await readVariant('plan-completed');
  const apiKey = await readVariant('api-key-completed');
  try {
    const quotaEntry = quota.results.executions[0]?.trials[0];
    const planEntry = plan.results.executions[0]?.trials[0];
    const apiKeyEntry = apiKey.results.executions[0]?.trials[0];
    expect.assert(quotaEntry && planEntry && apiKeyEntry);
    const render = (root: string, entry: NonNullable<typeof quotaEntry>) =>
      renderTrialDetails(root, entry, {
        evaluationId: 'fixture-evaluation',
        candidateName: 'malm-local-fixture',
        interface: 'cli',
        harnessLogo: '',
        trace: '<p>Trace</p>',
      });
    expect(render(quota.root, quotaEntry)).toMatch(/EVAL_PLAN_USAGE_LIMIT/u);
    expect(render(quota.root, quotaEntry)).toMatch(/wait for the plan usage limit to reset/iu);
    expect(render(plan.root, planEntry)).toMatch(/ChatGPT plan/u);
    expect(render(plan.root, planEntry)).toMatch(/Not applicable \(plan\)/u);
    expect(render(plan.root, planEntry)).not.toMatch(/\$0\.0000/u);
    expect(render(apiKey.root, apiKeyEntry)).toMatch(/API key/u);
    expect(render(apiKey.root, apiKeyEntry)).toMatch(/\$1\.2345/u);
    const html = await renderHtmlReport(quota.results, '2026-11-25T10:05:00.000Z');
    expect(html).toMatch(/EVAL_PLAN_USAGE_LIMIT/u);
    expect(html).toMatch(/ChatGPT plan/u);
  } finally {
    await Promise.all(
      [quota, plan, apiKey].map(({ root }) => rm(root, { recursive: true, force: true })),
    );
  }
});

test('the execution failure is replaced only for an incomplete all-interrupted execution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'malm-interruption-failure-'));
  try {
    const { executionId, trial: quotaTrial } = await writeExecution(root, 'quota');
    const revokedTrial = await writeTrial(
      root,
      executionId,
      'revoked',
      'scenario-0-coding-agent-0-repeat-2',
    );
    const incomplete = evalErrors.trialOutcomeIncomplete(executionId, root);
    const thrown = evalErrors.executionFailed('execution', executionId, root);
    const unrelatedTrial = await writeTrial(
      root,
      executionId,
      'unrelated',
      'scenario-0-coding-agent-0-repeat-3',
    );

    expect(
      await selectPlanInterruptionFailure(root, 'chatgpt-plan', incomplete, [quotaTrial], false),
    ).toStrictEqual({ failure: evalErrors.planUsageLimit(executionId), replaced: incomplete });

    expect(
      await selectPlanInterruptionFailure(
        root,
        'chatgpt-plan',
        incomplete,
        [quotaTrial, revokedTrial],
        false,
      ),
    ).toStrictEqual({ failure: evalErrors.planUsageLimit(executionId), replaced: incomplete });

    expect(
      await selectPlanInterruptionFailure(
        root,
        'chatgpt-plan',
        incomplete,
        [revokedTrial, quotaTrial],
        false,
      ),
    ).toStrictEqual({ failure: evalErrors.planSessionInvalid(executionId), replaced: incomplete });

    expect(
      await selectPlanInterruptionFailure(
        root,
        'chatgpt-plan',
        incomplete,
        [quotaTrial, unrelatedTrial],
        false,
      ),
    ).toStrictEqual({ failure: incomplete, replaced: null });

    expect(
      await selectPlanInterruptionFailure(root, 'chatgpt-plan', thrown, [quotaTrial], false),
    ).toStrictEqual({ failure: thrown, replaced: null });

    expect(
      await selectPlanInterruptionFailure(root, 'api-key', incomplete, [quotaTrial], false),
    ).toStrictEqual({ failure: incomplete, replaced: null });

    expect(
      await selectPlanInterruptionFailure(root, 'chatgpt-plan', incomplete, [quotaTrial], true),
    ).toStrictEqual({ failure: incomplete, replaced: null });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a retained 0.4.0 api-key result artifact still parses', async () => {
  const artifact = evaluationResultsArtifactSchema.parse(
    JSON.parse(await readFile(retainedArtifact, 'utf8')),
  );
  expect({
    schema_version: artifact.schema_version,
    auth_method: artifact.execution.coding_agents[0]?.auth_method,
    trial_auth_method: artifact.execution.trials[0]?.auth_method,
    result: artifact.execution.trials[0]?.result,
    interruption: artifact.execution.trials[0]?.interruption,
  }).toStrictEqual({
    schema_version: '0.4.0',
    auth_method: 'api-key',
    trial_auth_method: 'api-key',
    result: 'passed',
    interruption: undefined,
  });
});

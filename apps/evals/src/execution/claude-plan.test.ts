import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { evalConfigSchema, enumerateTrials, type EvalConfig } from '@malm/eval-contracts';
import { executeAssignedEvaluation } from './assigned/execute.ts';
import { RuntimeExitError } from './errors.ts';
import { launchHarbor } from './harbor/launch-harbor.ts';
import { harborEvaluationJobSchema } from './harbor/schemas/harbor-evaluation-job.schema.ts';
import { writeJobConfig } from './harbor/write-job-config.ts';
import { readRunRecord } from '../storage/execution-storage.ts';
import { saveTrialRecord } from '../storage/trial-storage.ts';
import { readResults } from '../results/read-results.ts';
import { candidate, config as mcpConfig } from './rerun.fixture.ts';

vi.mock(import('./harbor/launch-harbor.ts'), () => ({ launchHarbor: vi.fn() }));

const fixtures = join(import.meta.dirname, '../../../../fixtures/local-eval-run');
const tokenSentinel = `sk-ant-oat01-${'a'.repeat(80)}-plan-token-sentinel`;
const executionId = '00000000-0000-4000-8000-000000000001';
const planAuth = {
  execution_id: executionId,
  org_id: '00000000-0000-4000-8000-000000000002',
  plans: ['claude-plan' as const],
};
const kubernetes = {
  kubeconfig: '/tmp/kubeconfig',
  namespace: 'malm-rehearsal',
  image: `registry.example/malm@sha256:${'a'.repeat(64)}`,
  apparmor: 'required' as const,
  controller_managed: true,
};
const profile = {
  protocol: 'split_v1' as const,
  effective_concurrency: 1,
  process: { cpu_millis: 500, memory_mib: 768, pids: 192 },
  main: { cpu_millis: 500, memory_mib: 1024, pids: 64 },
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'malm-claude-plan-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const config = async (): Promise<EvalConfig> =>
  evalConfigSchema.parse(
    JSON.parse(await readFile(join(fixtures, 'claude-pass/eval.json'), 'utf8')),
  );

const filesUnder = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? filesUnder(join(directory, entry.name))
        : Promise.resolve([join(directory, entry.name)]),
    ),
  );
  return nested.flat();
};

const write = async (directory: string) => {
  const selected = await config();
  const task = join(directory, 'task');
  await mkdir(join(directory, 'evidence'), { recursive: true });
  await mkdir(join(directory, 'trials'), { recursive: true });
  await mkdir(task, { recursive: true });
  await writeJobConfig({
    directory,
    workspaceDirectory: directory,
    attempts: enumerateTrials('plan-eval', selected),
    evidenceDirectory: join(directory, 'evidence'),
    executionId: 'plan-eval',
    config: selected,
    candidate,
    taskDirectories: [task],
  });
};

const readJob = async (directory: string) =>
  harborEvaluationJobSchema.parse(
    JSON.parse(await readFile(join(directory, 'harbor-job.json'), 'utf8')),
  );

test('an API-key Claude execution configures a direct credential', async () => {
  const directory = join(root, 'run-api-key');
  await write(directory);
  const job = await readJob(directory);
  expect(job.agents[0]?.env).toStrictEqual({
    ANTHROPIC_API_KEY: 'malm-agent-0-placeholder',
  });
  expect(job.agents[0]?.kwargs['direct_credential']).toStrictEqual({
    source: 'ANTHROPIC_API_KEY',
    target: 'ANTHROPIC_API_KEY',
  });
  expect(job.agents[0]?.kwargs['oauth_token_path']).toStrictEqual(undefined);
});

test('a Kubernetes plan execution mounts the Secret path and never sends the token', async () => {
  const directory = join(root, 'kubernetes-plan');
  const selected = await config();
  const task = join(directory, 'task');
  await mkdir(join(directory, 'evidence'), { recursive: true });
  await mkdir(task, { recursive: true });
  await writeJobConfig({
    directory,
    workspaceDirectory: directory,
    attempts: enumerateTrials('plan-eval', selected),
    evidenceDirectory: join(directory, 'evidence'),
    executionId: 'plan-eval',
    config: selected,
    candidate,
    taskDirectories: [task],
    taskEnforcement: profile,
    kubernetes: { ...kubernetes, plan_auth: planAuth },
  });
  const job = await readJob(directory);
  expect(job.agents[0]?.env).toStrictEqual({});
  expect(job.agents[0]?.kwargs['mounted_oauth_token_path']).toStrictEqual(
    '/run/malm-plan/claude/oauth-token',
  );
  expect(job.agents[0]?.kwargs['oauth_token_path']).toStrictEqual(undefined);
  expect(job.agents[0]?.kwargs['direct_credential']).toStrictEqual(undefined);
  for (const path of await filesUnder(directory)) {
    const body = await readFile(path, 'utf8');
    expect({ path, leaked: body.includes(tokenSentinel) }).toStrictEqual({ path, leaked: false });
  }
});

test('a plan execution with Codex and OpenCode beside Claude mounts the token only for Claude', async () => {
  const directory = join(root, 'mixed-plan');
  const claude = await config();
  const claudeAgent = claude.agents[0];
  if (!claudeAgent) {
    throw new Error('The fixture needs a Claude agent.');
  }
  const selected = evalConfigSchema.parse({
    ...claude,
    env: { ...claude.env, OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' } },
    agents: [
      claudeAgent,
      { kind: 'codex', model: 'gpt-5.5', auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' } },
      {
        kind: 'opencode',
        model: 'openai/gpt-5.5',
        auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' },
      },
    ],
    settings: { repetitions: 1, concurrency: 30 },
  });
  const task = join(directory, 'task');
  await mkdir(join(directory, 'evidence'), { recursive: true });
  await mkdir(task, { recursive: true });
  await writeJobConfig({
    directory,
    workspaceDirectory: directory,
    attempts: enumerateTrials('plan-eval', selected),
    evidenceDirectory: join(directory, 'evidence'),
    executionId: 'plan-eval',
    config: selected,
    candidate,
    taskDirectories: [task],
    taskEnforcement: { ...profile, effective_concurrency: 30 },
    kubernetes: { ...kubernetes, plan_auth: planAuth },
  });
  const job = await readJob(directory);
  expect(job.agents.map((agent) => agent.kwargs['mounted_oauth_token_path'])).toStrictEqual([
    '/run/malm-plan/claude/oauth-token',
    undefined,
    undefined,
  ]);
});

test.each([
  { plan: true, auth: 'claude-plan', label: 'Claude plan', cost: 'Not applicable (plan)' },
  { plan: false, auth: 'api-key', label: 'API key', cost: 'Not measured' },
])('a Kubernetes assignment produces a $auth report', async ({ plan, auth, label, cost }) => {
  const claude = await config();
  const selected = evalConfigSchema.parse({
    ...mcpConfig,
    agents: claude.agents,
    env: claude.env,
    scenarios: mcpConfig.scenarios.slice(0, 1),
    settings: { concurrency: 1, repetitions: 2 },
  });
  const attempts = enumerateTrials(executionId, selected);
  const directory = join(root, 'run');
  const launch = vi.mocked(launchHarbor);
  launch.mockClear();
  launch.mockImplementation(async ({ workspaceDirectory }) => {
    await Promise.all(
      attempts.map((attempt) =>
        saveTrialRecord(workspaceDirectory, { ...attempt, status: 'failed' }),
      ),
    );
    return 'completed';
  });
  const result = await executeAssignedEvaluation({
    execution_id: executionId,
    directory,
    input_directory: root,
    config: selected,
    candidate,
    attempts,
    environment: { ANTHROPIC_API_KEY: 'synthetic-assignment-nonce' },
    task_enforcement: profile,
    kubernetes: { ...kubernetes, ...(plan ? { plan_auth: planAuth } : {}) },
  });

  expect(launch).toHaveBeenCalledOnce();
  expect((await readRunRecord(directory)).plans).toStrictEqual(plan ? [auth] : undefined);
  const results = await readResults(
    selected.evaluation_id,
    { execution_id: executionId },
    directory,
  );
  expect(results.executions[0]?.agents.map((agent) => agent.auth_method)).toStrictEqual([auth]);
  expect(results.executions[0]?.trials.map((trial) => trial.auth_method)).toStrictEqual([
    auth,
    auth,
  ]);
  expect(result.report.status).toBe('available');
  const markup = await readFile(result.report.path, 'utf8');
  expect(markup).toContain(`<span>Authentication</span><p>${label}</p>`);
  expect(markup).toContain(`<span>Cost (USD)</span><p class="mono">${cost}</p>`);
  if (plan) {
    expect(markup).toContain(
      'with the Claude plan added: <code>malm --profile local eval execute --evaluation &lt;evaluation_id&gt;</code>',
    );
    expect(markup).not.toContain('data-copy-rerun=');
  } else {
    const trials = attempts.map(({ trial_id }) => ` --trial &#39;${trial_id}&#39;`).join('');
    expect(markup.match(/data-copy-rerun="([^"]+)"/u)?.[1]).toBe(
      `malm execution rerun --evaluation &#39;${selected.evaluation_id}&#39; --execution &#39;${executionId}&#39;${trials}`,
    );
  }
});

test('each agent records the plan or key it ran on in a mixed-plan execution', async () => {
  const selected = evalConfigSchema.parse({
    ...mcpConfig,
    agents: [
      {
        kind: 'claude',
        model: 'claude-sonnet-5-5',
        auth: { kind: 'api-key', key_env: 'ANTHROPIC_API_KEY' },
      },
      { kind: 'codex', model: 'gpt-5.5', auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' } },
      {
        kind: 'opencode',
        model: 'openai/gpt-5.5',
        auth: { kind: 'api-key', key_env: 'OPENAI_API_KEY' },
      },
    ],
    scenarios: mcpConfig.scenarios.slice(0, 1),
    env: {
      ANTHROPIC_API_KEY: { kind: 'env', from_env: 'ANTHROPIC_API_KEY' },
      OPENAI_API_KEY: { kind: 'env', from_env: 'OPENAI_API_KEY' },
    },
    settings: { concurrency: 3, repetitions: 1 },
  });
  const attempts = enumerateTrials(executionId, selected);
  const directory = join(root, 'mixed-plans');
  const launch = vi.mocked(launchHarbor);
  launch.mockClear();
  launch.mockImplementation(async ({ workspaceDirectory }) => {
    await Promise.all(
      attempts.map((attempt) =>
        saveTrialRecord(workspaceDirectory, { ...attempt, status: 'failed' }),
      ),
    );
    return 'completed';
  });
  await executeAssignedEvaluation({
    execution_id: executionId,
    directory,
    input_directory: root,
    config: selected,
    candidate,
    attempts,
    environment: {
      ANTHROPIC_API_KEY: 'synthetic-anthropic-nonce',
      OPENAI_API_KEY: 'synthetic-openai-nonce',
    },
    task_enforcement: { ...profile, effective_concurrency: 3 },
    kubernetes: {
      ...kubernetes,
      plan_auth: { ...planAuth, plans: ['claude-plan', 'chatgpt-plan'] },
    },
  });

  const results = await readResults(
    selected.evaluation_id,
    { execution_id: executionId },
    directory,
  );
  expect(results.executions[0]?.agents.map((agent) => agent.auth_method)).toStrictEqual([
    'claude-plan',
    'chatgpt-plan',
    'api-key',
  ]);
  expect(results.executions[0]?.trials.map((trial) => trial.auth_method)).toStrictEqual([
    'claude-plan',
    'chatgpt-plan',
    'api-key',
  ]);
});

test.each([
  { trialStatus: 'completed' as const, expected: 'completed' },
  { trialStatus: 'running' as const, expected: 'failed' },
])(
  'a runtime that exits badly after $trialStatus trials ends $expected',
  async ({ trialStatus, expected }) => {
    const claude = await config();
    const selected = evalConfigSchema.parse({
      ...mcpConfig,
      agents: claude.agents,
      env: claude.env,
      scenarios: mcpConfig.scenarios.slice(0, 1),
      settings: { concurrency: 1, repetitions: 1 },
    });
    const attempts = enumerateTrials(executionId, selected);
    const launch = vi.mocked(launchHarbor);
    launch.mockClear();
    launch.mockImplementation(async ({ workspaceDirectory }) => {
      await Promise.all(
        attempts.map((attempt) =>
          saveTrialRecord(workspaceDirectory, { ...attempt, status: trialStatus }),
        ),
      );
      throw new RuntimeExitError('The runtime exited unsuccessfully (runtime job exited SIGINT).');
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const directory = join(root, 'run');
    const result = await executeAssignedEvaluation({
      execution_id: executionId,
      directory,
      input_directory: root,
      config: selected,
      candidate,
      attempts,
      environment: { ANTHROPIC_API_KEY: 'synthetic-assignment-nonce' },
      task_enforcement: profile,
      kubernetes: { ...kubernetes, plan_auth: planAuth },
    });

    expect(result.status).toBe(expected);
    expect(stderr.mock.calls).toStrictEqual(
      expected === 'completed'
        ? [
            [
              'runtime warning: the runtime exited unsuccessfully after every trial completed; trial outcomes were kept.\n',
            ],
          ]
        : [],
    );
    expect(result.failure?.code).toBe(
      expected === 'completed' ? undefined : 'EVAL_EXECUTION_FAILED',
    );
  },
);

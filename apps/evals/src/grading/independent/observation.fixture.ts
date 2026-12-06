import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { v4 as randomUUID } from 'uuid';
import {
  MTEST_LINEAR_DOCUMENT_SHA256,
  MTEST_LINEAR_ENDPOINT,
  MTEST_LINEAR_QUERY_VERSION,
  MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
  MTEST_PROJECT,
  MTEST_TEAM,
  mtestEvalConfigSchema,
  judgeEvidenceManifestSchema,
  runRecordSchema,
  trialRecordSchema,
  type MtestObservedIssue,
} from '@malm/eval-contracts';
import { evidenceDigest } from '../../evidence/review/package-evidence.ts';
import { candidate } from '../../execution/rerun.fixture.ts';

export const observationIssueId = '08b9022e-c2a9-4777-9673-02fd3179ca57';
const labelId = '08b9022e-c2a9-4777-9673-02fd3179ca58';
const stateId = '08b9022e-c2a9-4777-9673-02fd3179ca59';
const beforeIdentity = '08b9022e-c2a9-4777-9673-02fd3179ca60';
const afterIdentity = '08b9022e-c2a9-4777-9673-02fd3179ca61';
const digest = (value: string) => value.repeat(64).slice(0, 64);

export const observedIssue = (overrides: Partial<MtestObservedIssue> = {}): MtestObservedIssue => ({
  id: observationIssueId,
  identifier: 'MTEST-1',
  title: 'Update the issue',
  description: 'Original description',
  priority: 2,
  archivedAt: null,
  createdAt: '2026-11-01T09:00:00.000Z',
  updatedAt: '2026-11-01T09:00:00.000Z',
  state: { id: stateId, name: 'Todo', type: 'unstarted' },
  assignee: null,
  team: { id: MTEST_TEAM.id, key: MTEST_TEAM.key },
  project: { id: MTEST_PROJECT.id, name: MTEST_PROJECT.name },
  labels: [{ id: labelId, name: 'mtest' }],
  ...overrides,
});

const writeJson = async (root: string, path: string, value: unknown) => {
  const bytes = Buffer.from(JSON.stringify(value, null, 2));
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), bytes);
  return { path, bytes: bytes.length, sha256: evidenceDigest(bytes) };
};

/** A saved-grading layout with frozen checks, a review snapshot and typed task records. */
export const observationFixture = async (
  options: { declared?: boolean; collide?: boolean } = {},
) => {
  const declared = options.declared ?? true;
  const directory = await mkdtemp(join(tmpdir(), 'malm-observation-grade-'));
  const trialId = 'scenario-0-coding-agent-0-repeat-1';
  const harborTrialId = randomUUID();
  const config = mtestEvalConfigSchema.parse({
    name: 'Observation fixture',
    evaluation_id: 'observation-fixture',
    company: {
      id: 'inventory',
      name: 'Inventory, Inc.',
      logo_url: 'https://inventory.example/logo.svg',
      product: { id: 'inventory-mcp', name: 'Inventory MCP' },
    },
    interface: {
      kind: 'mcp-http',
      server_name: 'inventory',
      url: 'https://example.invalid/mcp',
    },
    agents: [
      {
        kind: 'codex',
        model: 'model-a',
        auth: { kind: 'api-key', key_env: 'FIRST_KEY' },
      },
    ],
    env: { FIRST_KEY: { kind: 'env', from_env: 'FIRST_KEY' } },
    settings: { repetitions: 1, concurrency: 1 },
    scenarios: [
      {
        id: 'scenario-0',
        prompt: 'Update the issue.',
        observation: {
          kind: 'linear_mtest_update',
          read_connection: {
            kind: 'connection',
            name: 'mtest-linear-read',
            field: 'read_token',
            id: '70000000-0000-4000-8000-000000000001',
            revision: 1,
          },
          allocations: [{ agent_index: 0, repetition: 1, issue_id: observationIssueId }],
        },
        requirements: declared
          ? [{ id: 'protected-fields', kind: 'linear-observation' as const }]
          : [{ id: 'budget', kind: 'call-limit' as const, max_calls: 3 }],
      },
    ],
  });
  const scenario = config.scenarios[0];
  if (!scenario) {
    throw new Error('Observation fixture scenario is missing.');
  }
  const run = runRecordSchema.parse({
    execution_id: '88888888-8888-4888-8888-888888888888',
    evaluation_id: config.evaluation_id,
    status: 'completed',
    created_at: '2026-11-01T12:00:00.000Z',
    finished_at: '2026-11-01T12:10:00.000Z',
    config,
    candidate,
    grading_policy: 'independent-v1',
    harbor_directory: join(directory, 'harbor'),
  });
  const trial = trialRecordSchema.parse({
    trial_id: trialId,
    execution_id: run.execution_id,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: 1,
    attempt: 1,
    status: 'completed',
    harbor_trial_id: harborTrialId,
  });
  const snapshotPath = `judgments/${trialId}/${randomUUID()}/evidence`;
  const task = await writeJson(directory, `${snapshotPath}/task.json`, { steps: [] });
  const collidingSource = options.collide
    ? await writeJson(directory, `${snapshotPath}/controller-observation/before.json`, {
        phase: 'before',
      })
    : undefined;
  const manifest = judgeEvidenceManifestSchema.parse({
    version: 2,
    execution_id: run.execution_id,
    trial_id: trialId,
    limitations: [],
    sources: [
      {
        source_id: 'task.json',
        original: { path: 'task.json' },
        role: 'task',
        status: 'available',
        path: 'task.json',
        format: 'json',
        bytes: task.bytes,
        sha256: task.sha256,
        original_sha256: task.sha256,
        redacted: false,
      },
      ...(collidingSource
        ? [
            {
              source_id: 'controller-observation-before.json',
              original: { path: 'controller-observation/before.json' },
              role: 'task' as const,
              status: 'available' as const,
              path: 'controller-observation/before.json',
              format: 'json' as const,
              bytes: collidingSource.bytes,
              sha256: collidingSource.sha256,
              original_sha256: collidingSource.sha256,
              redacted: false,
            },
          ]
        : []),
    ],
  });
  const evidence = await writeJson(directory, `${snapshotPath}/manifest.json`, manifest);
  const frozenFinding = declared
    ? {
        requirement_id: 'protected-fields',
        verdict: 'ungradable' as const,
        observation: null,
        evidence: [],
        explanation: MTEST_OBSERVATION_PLACEHOLDER_EXPLANATION,
      }
    : {
        requirement_id: 'budget',
        verdict: 'ungradable' as const,
        observation: { confirmed_calls: 0, max_calls: 3, coverage: 'partial' },
        evidence: [],
        explanation: 'Synthetic partial coverage.',
      };
  const checks = await writeJson(
    directory,
    `judgments/${trialId}/executions/${harborTrialId}/checks.json`,
    {
      version: 1,
      task_execution_id: harborTrialId,
      task_outcome: 'completed',
      evidence_sha256: evidence.sha256,
      checks: { requirements: scenario.requirements, findings: [frozenFinding] },
      limitations: [],
    },
  );
  const scope = {
    org_id: '11111111-1111-4111-8111-111111111111',
    execution_id: run.execution_id,
    trial_id: trialId,
    attempt: 1,
    request_id: '33333333-3333-4333-8333-333333333333',
    controller_id: '44444444-4444-4444-8444-444444444444',
    controller_epoch: 1,
  };
  const binding = {
    source_sha256: digest('a'),
    config_sha256: digest('b'),
    artifact_sha256: digest('c'),
  };
  const before = (value: MtestObservedIssue = observedIssue()) => ({
    protocol: 'linear_mtest_observation_v2' as const,
    phase: 'before' as const,
    generation: 1 as const,
    issue_id: observationIssueId,
    scope,
    identity: beforeIdentity,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    ...binding,
    destination: MTEST_LINEAR_ENDPOINT,
    observed_at: '2026-11-01T12:01:00.000Z',
    committed_at: '2026-11-01T12:01:01.000Z',
    issue: value,
  });
  const after = (
    value: MtestObservedIssue = observedIssue(),
    overrides: Record<string, unknown> = {},
  ) => ({
    protocol: 'linear_mtest_observation_v2' as const,
    phase: 'after' as const,
    generation: 1 as const,
    issue_id: observationIssueId,
    scope,
    identity: afterIdentity,
    query_version: MTEST_LINEAR_QUERY_VERSION,
    document_sha256: MTEST_LINEAR_DOCUMENT_SHA256,
    ...binding,
    destination: MTEST_LINEAR_ENDPOINT,
    observed_at: '2026-11-01T12:09:00.000Z',
    committed_at: '2026-11-01T12:09:01.000Z',
    capture_sha256: digest('d'),
    stop_proof_sha256: digest('e'),
    pod_identity_sha256: digest('f'),
    release_acknowledgement_sha256: digest('a'),
    stopped_at: '2026-11-01T12:08:00.000Z',
    released_at: '2026-11-01T12:08:05.000Z',
    ...overrides,
    issue: value,
  });
  await writeJson(directory, `judgments/${trialId}/executions/${harborTrialId}/state.json`, {
    version: 1,
    execution_id: run.execution_id,
    trial_id: trialId,
    task_execution_id: harborTrialId,
    policy_version: 'independent-v1',
    advisory: false,
    checks: { path: checks.path, sha256: checks.sha256 },
    status: 'completed',
    task_finished_at: run.finished_at,
    evidence_ready_at: run.finished_at,
    queued_at: null,
    started_at: null,
    finished_at: run.finished_at,
    snapshot: { path: snapshotPath, sha256: evidence.sha256 },
    reviews: [],
    error: null,
  });
  return {
    directory,
    run,
    trial,
    scenario,
    snapshotPath,
    frozenFinding,
    before,
    after,
    writeReceipt: (phase: 'before' | 'after', value: unknown) =>
      writeJson(directory, `${snapshotPath}/controller-observation/${phase}.json`, value),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
};

import { canonicalJson, toJsonValue } from '@malm/contracts';
import { expect, test, vi } from 'vitest';
import type * as Client from '../../client.ts';
import { readResults } from './results.ts';

const boundary = vi.hoisted(() => ({ context: vi.fn(), request: vi.fn() }));
vi.mock('./context.ts', () => ({
  loadEvidence: boundary.context,
  unchanged: vi.fn(),
}));
vi.mock('../../client.ts', async (original) => ({
  ...(await original<typeof Client>()),
  requestApiJson: boundary.request,
}));

const ids = {
  org: '10000000-0000-4000-8000-000000000001',
  evaluation: '10000000-0000-4000-8000-000000000002',
  execution: '10000000-0000-4000-8000-000000000003',
  request: '10000000-0000-4000-8000-000000000004',
  controller: '10000000-0000-4000-8000-000000000005',
};
const account = {
  origin: 'https://fixture.invalid',
  profile: 'fixture',
  allowLoopbackHttp: false,
  identity: { organization: { id: ids.org } },
};

const entry = (ordinal: number, verdict: 'passed' | 'incomplete') => {
  const trialId = `scenario-0-coding-agent-0-repeat-${String(ordinal + 1)}`;
  return {
    ordinal,
    trial_id: trialId,
    scenario_id: 'scenario-0',
    coding_agent_index: 0,
    repetition: ordinal + 1,
    attempt: 1,
    status: 'completed',
    task_may_have_started: true,
    checkpoint: null,
    grading_revision: {
      protocol: 'controller_saved_trial_head_v1',
      trial_id: trialId,
      attempt: 1,
      verdict,
    },
  };
};

const fixture = (verdicts: Array<'passed' | 'incomplete'>, reviewed = true) => {
  const page = {
    ...ids,
    protocol: 'controller_result_page_v1',
    selection_sha256: 'd'.repeat(64),
    entries: verdicts.map((verdict, index) => entry(index, verdict)),
    next: null,
  };
  const pageBytes = canonicalJson(toJsonValue(page));
  const manifest = {
    ...ids,
    protocol: 'controller_execution_checkpoint_v1',
    status: 'completed',
    sequence: 1,
    config_sha256: 'a'.repeat(64),
    input_sha256: 'b'.repeat(64),
    preparation_sha256: null,
    selection_sha256: page.selection_sha256,
    progress: {
      total: verdicts.length,
      queued: 0,
      preparing: 0,
      running: 0,
      finalizing: 0,
      stopping: 0,
      completed: verdicts.length,
      failed: 0,
      cancelled: 0,
      unknown: 0,
      retained: 0,
    },
    result_entries: verdicts.length,
    result_pages: {
      key: 'result-pages/0',
      bytes: pageBytes.bytes.length,
      sha256: pageBytes.hash,
    },
    redaction_checked: true,
    grading: {
      total: verdicts.length,
      passed: verdicts.filter((verdict) => verdict === 'passed').length,
      failed: 0,
      incomplete: verdicts.filter((verdict) => verdict === 'incomplete').length,
    },
  };
  const hash = canonicalJson(toJsonValue(manifest)).hash;
  boundary.context.mockResolvedValue({
    account,
    execution: {
      evaluation_id: ids.evaluation,
      execution_id: ids.execution,
      status: 'completed',
      work_request: { request_id: ids.request, action_revision: 1, action: 'execute' },
      selection_manifest: { count: verdicts.length, ordinals: [], sha256: page.selection_sha256 },
      config_snapshot: {
        scenarios: [
          {
            id: 'scenario-0',
            expectations: reviewed ? [{ id: 'four-tiers', expectation: 'Fixture.' }] : [],
          },
        ],
      },
    },
    root: '/execution',
    manifest,
    hash,
    current: true,
    source: null,
  });
  boundary.request.mockResolvedValue({ checkpoint_sha256: hash, page });
  return { page, manifest, hash };
};

test('the recovery hint names the first trial whose final verdict is incomplete', async () => {
  boundary.request.mockReset();
  const { hash } = fixture(['passed', 'incomplete']);
  const result = await readResults(account, {
    evaluation: ids.evaluation,
    execution: ids.execution,
    check: true,
  });
  expect(boundary.request).toHaveBeenCalledWith(
    account.origin,
    undefined,
    expect.stringContaining('/execution/result-pages?baseline='),
    expect.anything(),
    expect.objectContaining({}),
  );
  if (!('trial_index' in result.data)) {
    throw new Error('The controller result branch must expose its trial index.');
  }
  expect({
    verdict: result.data.verdict,
    trialIndex: result.data.trial_index,
    trialHint: result.data.next_action?.argv.at(-2),
    checkpoint: result.data.checkpoint_sha256,
  }).toStrictEqual({
    verdict: 'incomplete',
    trialIndex: { entries: 2, page_size: 100 },
    trialHint: 'scenario-0-coding-agent-0-repeat-2',
    checkpoint: hash,
  });
});

test('a fully passed execution gives no recovery hint or result page read', async () => {
  boundary.request.mockReset();
  fixture(['passed', 'passed']);
  const result = await readResults(account, {
    evaluation: ids.evaluation,
    execution: ids.execution,
    check: true,
  });
  expect(boundary.request).not.toHaveBeenCalled();
  expect({
    verdict: result.data.verdict,
    hasHint: Object.hasOwn(result.data, 'next_action'),
  }).toStrictEqual({ verdict: 'passed', hasHint: false });
});

test('an incomplete trial without independent reviews gets no judge hint', async () => {
  boundary.request.mockReset();
  fixture(['passed', 'incomplete'], false);
  const result = await readResults(account, {
    evaluation: ids.evaluation,
    execution: ids.execution,
    check: true,
  });
  expect({
    verdict: result.data.verdict,
    hasHint: Object.hasOwn(result.data, 'next_action'),
  }).toStrictEqual({ verdict: 'incomplete', hasHint: false });
});

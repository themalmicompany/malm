import { expect, test } from 'vitest';
import type { CheckFinding, EvalRequirement } from '@malm/eval-contracts';
import {
  renderCheckDetails,
  renderCheckEvidence,
} from './components/render-requirement-details.ts';

const requirement: EvalRequirement = {
  id: 'synthetic-lookup',
  kind: 'mcp',
  match: { tool: 'inventory_lookup' },
  expect: { success: true },
};
const finding: CheckFinding = {
  requirement_id: requirement.id,
  verdict: 'fail',
  observation: { attempts: [], observed_calls: [] },
  explanation: 'Synthetic retained evidence has no matching call.',
  evidence: [],
};

test('CLI requirements distinguish the recorded command from its explanation', () => {
  const output = renderCheckDetails(
    [
      {
        id: 'other-command',
        kind: 'cli',
        match: { any_of: [{ prefix: ['other', '<list>'] }] },
        expect: { exit_code: 7 },
      },
    ],
    [],
  );
  expect(output).toMatch(/<code>other &lt;list&gt;<\/code>/u);
  expect(output).toMatch(/Command prefix required\. Exit code 7\./u);
});

test('configured requirements are visible rows with data-grounded call status', () => {
  const markup = renderCheckDetails([requirement], [finding]);
  expect(markup).toMatch(/inventory_lookup/u);
  expect(markup).toMatch(/Expected successful tool call/u);
  expect(markup).toMatch(/No matching call/u);
  expect(markup).not.toMatch(/<details|Technical details|Original requirement| · /u);
});

test('a matched call that failed an expectation is not labelled a missing call', () => {
  const markup = renderCheckDetails(
    [requirement],
    [
      {
        ...finding,
        observation: { attempts: [{ verdict: 'fail' }], observed_calls: [] },
      },
    ],
  );
  expect(markup).not.toMatch(/No matching call/u);
  expect(markup).toMatch(/Failed/u);
});

test('missing findings and unsuccessful-call requirements do not imply success', () => {
  const markup = renderCheckDetails([{ ...requirement, expect: { success: false } }], []);
  expect(markup).toMatch(/Expected unsuccessful tool call/u);
  expect(markup).toMatch(/Not graded/u);
  expect(markup).not.toMatch(/No matching call|Passed/u);
});

test('grader errors remain errors rather than ungradable outcomes', () => {
  const markup = renderCheckDetails(
    [requirement],
    [
      {
        ...finding,
        verdict: 'error',
        error: { code: 'synthetic', message: 'Synthetic error', hint: 'Synthetic hint' },
      },
    ],
  );
  expect(markup).toMatch(/>Error</u);
  expect(markup).not.toMatch(/>Ungradable</u);
});

test('call budgets display observed counts only with complete retained coverage', () => {
  const budget: EvalRequirement = {
    id: 'budget',
    kind: 'call-limit',
    max_calls: 3,
  };
  const complete = {
    ...finding,
    requirement_id: 'budget',
    verdict: 'pass' as const,
    observation: { confirmed_calls: 0, max_calls: 3, coverage: 'complete' },
  };
  expect(renderCheckDetails([budget], [complete])).toMatch(/0\/3 calls/u);
  for (const coverage of ['partial', 'unavailable']) {
    const markup = renderCheckDetails(
      [budget],
      [{ ...complete, observation: { ...complete.observation, coverage } }],
    );
    expect(markup).not.toMatch(/0\/3 calls/u);
    expect(markup).toMatch(/At most 3 calls/u);
  }
});

test('grading records preserve exact requirements, observations and evidence locations', () => {
  const markup = renderCheckEvidence(
    '/synthetic',
    [requirement],
    [
      {
        ...finding,
        observation: { attempts: [], observed_calls: [{ tool: '<other-tool>', arguments: {} }] },
        evidence: [{ path: 'evidence/trace.json', line: 7, pointer: '/steps/2' }],
      },
    ],
  );
  expect(markup).toMatch(/Original requirement/u);
  expect(markup).toMatch(/&quot;tool&quot;: &quot;inventory_lookup&quot;/u);
  expect(markup).toMatch(/&quot;success&quot;: true/u);
  expect(markup).toMatch(/Saved observation/u);
  expect(markup).toMatch(/&lt;other-tool&gt;/u);
  expect(markup).toMatch(/Synthetic retained evidence has no matching call\./u);
  expect(markup).toMatch(/href="\.\.\/evidence\/trace.json"/u);
  expect(markup).toMatch(/line 7/u);
  expect(markup).toMatch(/\/steps\/2/u);
});

test('tool alternatives are displayed as choices in report labels and expectations', () => {
  const markup = renderCheckDetails(
    [
      {
        ...requirement,
        match: { tool: ['list-deployments', 'get-logs'] },
      },
    ],
    [],
  );
  expect(markup).toMatch(/List-deployments or get-logs/u);
  expect(markup).toMatch(/<code>list-deployments or get-logs<\/code>/u);
});

const observationRequirement: EvalRequirement = {
  id: 'protected-fields',
  kind: 'linear-observation',
  description: 'Protected <state> survives.',
};
const observation = {
  issue_id: '08b9022e-c2a9-4777-9673-02fd3179ca57',
  query_version: 'found62_mtest_snapshot_v1',
  document_sha256: '81bcad570808683178c43955a7c19425cf49cb0899ece2a77d125b74e5640705',
  before: {
    identity: '08b9022e-c2a9-4777-9673-02fd3179ca60',
    observed_at: '2026-11-01T12:01:00.000Z',
    description_sha256: 'a'.repeat(64),
  },
  after: {
    identity: '08b9022e-c2a9-4777-9673-02fd3179ca61',
    observed_at: '2026-11-01T12:09:00.000Z',
    description_sha256: 'a'.repeat(64),
  },
  labels: { before: [], after: [] },
  project_id: null,
  team_id: '8066a00e-557a-4129-a436-f8ad34403d71',
  state_id: null,
  changed: ['state'],
};

test('linear observation checks state the rule, status, changed fields and both citations', () => {
  const finding: CheckFinding = {
    requirement_id: observationRequirement.id,
    verdict: 'fail',
    observation,
    evidence: [
      { path: 'evidence/controller-observation/before.json' },
      { path: 'evidence/controller-observation/after.json' },
    ],
    explanation: 'Protected Linear fields changed: state.',
  };
  const markup = renderCheckDetails([observationRequirement], [finding]);
  expect(markup).toMatch(/Protected &lt;state&gt; survives\./u);
  expect(markup).toMatch(/Only <code>title<\/code> and <code>updatedAt<\/code> may change/u);
  expect(markup).toMatch(/>Failed</u);
  const evidence = renderCheckEvidence('/synthetic', [observationRequirement], [finding]);
  expect(evidence).toMatch(/Observed issue <code>08b9022e-c2a9-4777-9673-02fd3179ca57<\/code>/u);
  expect(evidence).toMatch(/Changed protected fields: <code>state<\/code>/u);
  expect(evidence).toMatch(/href="\.\.\/evidence\/controller-observation\/before\.json"/u);
  expect(evidence).toMatch(/href="\.\.\/evidence\/controller-observation\/after\.json"/u);
  expect(evidence).not.toMatch(/Original description/u);
});

test('observation-shaped data on another requirement kind is not rendered as MTEST', () => {
  const markup = renderCheckEvidence(
    '/synthetic',
    [requirement],
    [{ ...finding, observation: { issue_id: 'synthetic', changed: ['state'] } }],
  );
  expect(markup).not.toMatch(/Observed issue|No protected field changed/u);
  expect(markup).not.toMatch(/Changed protected fields/u);
});

test('an ungradable observation names its bounded reason without a verdict', () => {
  const finding: CheckFinding = {
    requirement_id: observationRequirement.id,
    verdict: 'ungradable',
    observation: { reason: 'SCOPE_MISMATCH' },
    evidence: [],
    explanation: 'The sealed Linear observation receipts cannot be graded.',
  };
  const markup = renderCheckDetails([observationRequirement], [finding]);
  expect(markup).toMatch(/>Ungradable</u);
  expect(markup).not.toMatch(/>Passed|>Failed/u);
  expect(renderCheckEvidence('/synthetic', [observationRequirement], [finding])).toMatch(
    /Observation reason: <code>SCOPE_MISMATCH<\/code>/u,
  );
});

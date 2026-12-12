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
const observationRequirement: EvalRequirement = {
  id: 'protected-fields',
  kind: 'linear-observation',
  description: 'Protected <state> survives.',
};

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

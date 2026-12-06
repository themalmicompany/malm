import { expect, test } from 'vitest';
import { renderExpectationReviews } from './components/render-agent-feedback.ts';
import { trial } from './fixtures/render-trial-summary.fixture.ts';

test('independent review shows configured expectations and safely rendered reviews', () => {
  const entry = trial();
  entry.scenario.expectations = [
    { id: 'read-only', text: 'Do not modify `records`.' },
    { id: 'explain', text: 'Explain what was found.' },
  ];
  entry.grade = {
    grade_id: 'synthetic',
    grading_policy: 'independent-v1',
    execution_id: 'synthetic-run',
    trial_id: 'synthetic-trial',
    created_at: '2026-01-01T00:00:00Z',
    grader: { name: 'synthetic', version: '1' },
    limitations: [],
    checks: { requirements: [], findings: [] },
    reviews: [
      {
        expectation_id: 'read-only',
        expectation: 'Do not modify records.',
        grade: 'passed',
        explanation: 'Used only **lookup**. <script>bad()</script>',
        supporting_interaction: '`lookup` returned an item. <script>bad()</script>',
        evidence: [{ path: 'private/review.json' }],
        attribution: 'independent_judge',
        judgment: {
          path: 'judgments/review.json',
          sha256: 'c'.repeat(64),
          judgment_id: '00000000-0000-4000-8000-000000000002',
          attempt_id: '00000000-0000-4000-8000-000000000003',
        },
      },
    ],
  };
  const markup = renderExpectationReviews('/synthetic', entry);
  expect(markup).toMatch(
    /Expectation[\s\S]*Do not modify <code>records<\/code>\.[\s\S]*Independent review[\s\S]*Used only <strong>lookup<\/strong>\./u,
  );
  expect(markup).not.toMatch(/<script>/u);
  expect(markup).toMatch(/&lt;script&gt;/u);
  expect(markup).toMatch(/Explain what was found\.[\s\S]*No saved review/u);
  expect(markup).not.toMatch(/<details|private\/review.json|Expectation ID:/u);
});

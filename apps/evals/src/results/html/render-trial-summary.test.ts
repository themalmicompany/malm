import { expect, test } from 'vitest';
import { renderTrialSummary, resultReason } from './components/render-trial-summary.ts';
import { scenarioResultLabel } from '../../grading/shared/scenario-result.ts';
import { renderTrialDetails } from './components/render-trial-details.ts';
import { renderAgentFeedback } from './components/render-agent-feedback.ts';
import { renderCheckDetails } from './components/render-requirement-details.ts';
import { step, text, trial } from './fixtures/render-trial-summary.fixture.ts';

test('task usage is expanded, excludes debrief usage, and leaves header metadata out of the sidebar', () => {
  const markup = renderTrialSummary(trial());
  const content = text(markup);
  expect(markup).not.toMatch(/<details\b/iu);
  expect(content).toMatch(/Total tokens\s+1,?500/iu);
  expect(content).toMatch(/Input(?: tokens)?\s+1,?200/iu);
  expect(content).toMatch(/Output(?: tokens)?\s+300/iu);
  expect(content).toMatch(/Cache(?:d)?(?: tokens)?\s+800/iu);
  expect(content).not.toMatch(/Cost \(USD\)|Task time|Automated checks|Agent expectation review/u);
  expect(content).not.toMatch(/70,?000|80,?000|90,?000|999|9\.876543/u);
});

test('missing task measurements remain Unavailable rather than zero or debrief values', () => {
  const entry = trial();
  expect.assert('steps' in entry.evidence.harbor);
  entry.evidence.harbor.steps.task = {
    ...step(),
    duration_seconds: null,
    usage: { input_tokens: null, output_tokens: null, cache_tokens: null, cost_usd: null },
  };
  const content = text(renderTrialSummary(entry));
  for (const label of [
    'Total tokens',
    'Input(?: tokens)?',
    'Output(?: tokens)?',
    'Cache(?:d)?(?: tokens)?',
  ]) {
    expect(content).toMatch(new RegExp(`${label}\\s+Unavailable`, 'iu'));
  }
  expect(content).not.toMatch(/\$0|70,?000|80,?000|90,?000|999/u);
});

test('partial token measurements do not establish a total', () => {
  const entry = trial();
  expect.assert('steps' in entry.evidence.harbor);
  expect.assert(entry.evidence.harbor.steps.task);
  entry.evidence.harbor.steps.task.usage.output_tokens = null;
  expect(text(renderTrialSummary(entry))).toMatch(/Total tokens\s+Unavailable/iu);
});

test('interface call counts distinguish complete, partial and unavailable coverage', () => {
  const entry = trial();
  entry.scenario.requirements = [{ id: 'budget', kind: 'call-limit', max_calls: 3 }];
  entry.grade = {
    grade_id: 'synthetic',
    grading_policy: 'independent-v1',
    execution_id: 'synthetic-run',
    trial_id: 'synthetic-trial',
    created_at: '2026-01-01T00:00:00Z',
    grader: { name: 'synthetic', version: '1' },
    limitations: [],
    reviews: [],
    checks: { requirements: entry.scenario.requirements, findings: [] },
  };
  const values = ['complete', 'partial', 'unavailable'].map((coverage) => {
    expect.assert(entry.grade);
    entry.grade.checks.findings = [
      {
        requirement_id: 'budget',
        verdict: 'ungradable',
        explanation: 'Recorded coverage',
        evidence: [],
        observation: { confirmed_calls: 0, max_calls: 3, coverage },
      },
    ];
    return renderTrialSummary(entry).match(/<dt>Interface calls<\/dt><dd>(.*?)<\/dd>/u)?.[1];
  });
  expect(values).toStrictEqual(['0', '0 or more', 'Unavailable']);
});

for (const result of ['passed', 'failed', 'ungradable', 'error', 'not_graded'] as const) {
  test(`the sidebar preserves the ${result} scenario outcome`, () => {
    const entry = trial();
    entry.result = result;
    expect(text(renderTrialSummary(entry))).toMatch(
      new RegExp(`\\b${scenarioResultLabel[result]}\\b`, 'u'),
    );
  });
}

test('check labels come from configured descriptions and MCP tool names', () => {
  const entry = trial();
  entry.scenario.requirements = [
    {
      id: 'opaque-a',
      kind: 'mcp',
      description: 'Locate the selected item',
      match: { tool: 'inventory_lookup' },
      expect: { success: true },
    },
    {
      id: 'opaque-b',
      kind: 'mcp',
      match: { tool: 'inventory_details' },
      expect: { success: true },
    },
  ];
  const markup = renderCheckDetails(entry.scenario.requirements, []);
  const content = text(markup);
  expect(content).toMatch(/inventory_lookup/u);
  expect(markup).toMatch(/title="Locate the selected item"/u);
  expect(content).toMatch(/inventory_details/u);
});

test('model and version information belongs to the dialog header rather than sidebar', () => {
  expect(text(renderTrialSummary(trial()))).not.toMatch(/synthetic-model|synthetic-version/u);
});

test('failure summaries distinguish missing MCP calls from failed matching commands', () => {
  const entry = trial();
  entry.result = 'failed';
  entry.scenario.requirements = [
    { id: 'lookup', kind: 'mcp', match: { tool: 'inventory_lookup' }, expect: { success: true } },
  ];
  entry.grade = {
    grade_id: 'synthetic-grade',
    grading_policy: 'independent-v1',
    execution_id: 'synthetic-run',
    trial_id: 'synthetic-trial',
    created_at: '2026-01-01T00:00:00Z',
    grader: { name: 'synthetic', version: '1' },
    limitations: [],
    reviews: [],
    checks: {
      requirements: entry.scenario.requirements,
      findings: [
        {
          requirement_id: 'lookup',
          verdict: 'fail',
          explanation: 'Synthetic no matching call.',
          observation: { attempts: [], observed_calls: [] },
          evidence: [{ path: 'synthetic.json' }],
        },
      ],
    },
  };
  expect(resultReason(entry)).toStrictEqual('Required MCP calls were not recorded');
  entry.scenario.requirements = [
    {
      id: 'lookup',
      kind: 'cli',
      match: { any_of: [{ prefix: ['inventory', 'lookup'] }] },
      expect: { exit_code: 0 },
    },
  ];
  expect.assert(entry.grade);
  const finding = entry.grade.checks.findings[0];
  expect.assert(finding);
  finding.observation = {
    attempts: [{ verdict: 'fail' }],
    observed_commands: [],
  };
  expect(resultReason(entry)).toStrictEqual('1 of 1 configured checks failed.');
  entry.result = 'ungradable';
  finding.verdict = 'pass';
  entry.grade.reviews = [
    {
      expectation_id: 'read-only',
      expectation: 'Do not change records.',
      grade: 'ungradable',
      explanation: 'No supporting interaction was retained.',
      supporting_interaction: null,
      evidence: [],
      attribution: 'independent_judge',
      judgment: {
        path: 'judgments/review.json',
        sha256: 'c'.repeat(64),
        judgment_id: '00000000-0000-4000-8000-000000000002',
        attempt_id: '00000000-0000-4000-8000-000000000003',
      },
    },
  ];
  expect(resultReason(entry)).toStrictEqual(
    'Independent review lacks sufficient evidence to verify an expectation.',
  );
  finding.verdict = 'ungradable';
  entry.grade.reviews = [];
  expect(resultReason(entry)).toStrictEqual('Automated checks lack sufficient evidence.');
});

test('a passed trial only mentions AI review when a review was graded', () => {
  const entry = trial();
  entry.result = 'passed';
  entry.grade = {
    grade_id: 'synthetic',
    grading_policy: 'independent-v1',
    execution_id: 'synthetic-run',
    trial_id: 'synthetic-trial',
    created_at: '2026-01-01T00:00:00Z',
    grader: { name: 'synthetic', version: '1' },
    limitations: [],
    reviews: [],
    checks: { requirements: [], findings: [] },
  };
  const withoutReview = resultReason(entry);
  entry.grade.reviews = [
    {
      expectation_id: 'read-only',
      expectation: 'Do not change records.',
      grade: 'passed',
      explanation: 'No records changed.',
      supporting_interaction: null,
      evidence: [],
      attribution: 'independent_judge',
      judgment: {
        path: 'judgments/review.json',
        sha256: 'c'.repeat(64),
        judgment_id: '00000000-0000-4000-8000-000000000002',
        attempt_id: '00000000-0000-4000-8000-000000000003',
      },
    },
  ];
  expect({ withoutReview, withReview: resultReason(entry) }).toStrictEqual({
    withoutReview: 'Every configured check passed.',
    withReview: 'Every configured check and AI-reviewed expectation passed.',
  });
});

test('cost is Not measured when no usage was recorded, and kept when it was', () => {
  const costOf = (usage: { input_tokens: number; output_tokens: number; cost_usd: number }) => {
    const entry = trial();
    expect.assert('steps' in entry.evidence.harbor);
    expect.assert(entry.evidence.harbor.steps.task);
    entry.evidence.harbor.steps.task.usage = { ...usage, cache_tokens: 0 };
    const markup = renderTrialDetails('/synthetic', entry, {
      evaluationId: 'synthetic-evaluation',
      candidateName: 'Inventory',
      interface: 'mcp',
      harnessLogo: '',
      trace: '',
    });
    return /Cost \(USD\)<\/span><p class="mono">([^<]*)</u.exec(markup)?.[1];
  };
  expect(costOf({ input_tokens: 0, output_tokens: 0, cost_usd: 0 })).toBe('Not measured');
  expect(costOf({ input_tokens: 32257, output_tokens: 124, cost_usd: 0.0676 })).toBe('$0.0676');
});

test('details separate feedback and trace and show the prompt and version once', () => {
  const entry = trial();
  entry.trial.repetition = 3;
  const markup = renderTrialDetails('/synthetic', entry, {
    evaluationId: 'synthetic-evaluation',
    candidateName: 'Inventory <tool>',
    interface: 'mcp',
    harnessLogo: '',
    trace: '<p>Recorded trace fixture</p>',
  });
  expect(markup).toMatch(/Inventory &lt;tool&gt;/u);
  expect(markup.match(/synthetic-version/gu)).toStrictEqual(['synthetic-version']);
  expect(markup).toMatch(/class="task-prompt markdown"><p>Find an item\.<\/p>/u);
  expect(markup).not.toMatch(/class="attempt-picker"/u);
  expect(markup).toMatch(/data-attempt="/u);
  expect(markup).not.toMatch(/Attempt record:|Grade:|Attempt 1/u);
  expect(markup).toMatch(/data-tab="feedback"/u);
  expect(markup).toMatch(/data-tab="trace"/u);
  const feedback =
    markup.match(/data-panel="feedback"[^>]*>([\s\S]*?)data-panel="trace"/u)?.[1] ?? '';
  expect(feedback).toMatch(/Interface experience/u);
  expect(feedback).not.toMatch(/<details/u);
  expect(markup).toMatch(/Task time<\/span><p[^>]*>42\.5 s/u);
  expect(markup).toMatch(/Cost \(USD\)<\/span><p[^>]*>\$0\.0123/u);
  expect(feedback).not.toMatch(/Recorded trace fixture|View execution logs/u);
  expect(markup).toMatch(/data-panel="trace"[\s\S]*Recorded trace fixture/u);
  expect(markup).not.toMatch(/Usage details|Attempt identifiers|Technical evidence| · /u);
});

test('expanded agent observations distinguish suggestions from observed evidence', () => {
  const entry = trial();
  entry.evidence = {
    ...entry.evidence,
    debrief: {
      status: 'available',
      attribution: 'agent_reported',
      reference: { path: 'synthetic/observation.json', pointer: '/steps/0/message' },
      data: {
        interface_usage: { used: false, explanation: 'Synthetic interface summary' },
        friction: [
          {
            interaction: 'inventory_lookup',
            observation: 'Synthetic <observation>',
            impact: 'Synthetic impact',
            suggested_improvement: 'Synthetic unverified fix',
          },
        ],
        helpful: [
          {
            interaction: 'inventory_help',
            observation: 'Synthetic helpful observation',
            benefit: 'Synthetic benefit',
          },
        ],
      },
    },
  };
  const markup = renderAgentFeedback('/synthetic', entry);
  expect(markup).toMatch(/Synthetic &lt;observation&gt;/u);
  expect(markup).toMatch(/Synthetic impact/u);
  expect(markup).toMatch(/Synthetic helpful observation/u);
  expect(markup).toMatch(/Synthetic interface summary/u);
  expect(markup).not.toMatch(
    /synthetic\/observation.json|Source:|Experience feedback is informational/u,
  );
  expect(markup).toMatch(/<blockquote[^>]*><p>Synthetic interface summary<\/p>/u);
  expect(markup).toMatch(/Agent suggestion \(not independently verified\)/u);
  expect(markup).toMatch(/Synthetic unverified fix/u);
  expect(markup).not.toMatch(/<details| · |This feedback is not independently verified/u);
});

test('usage tooltip is associated with its icon and repetitions remain recorded data', () => {
  const entry = trial();
  entry.trial.repetition = 3;
  const markup = renderTrialSummary(entry);
  expect(markup).toMatch(/aria-describedby="synthetic-trial-usage-tip"/u);
  expect(markup).toMatch(/role="tooltip" id="synthetic-trial-usage-tip"/u);
});

test('trial details name recorded repetitions without rewriting prompt or trace evidence', () => {
  const entry = trial();
  entry.trial.repetition = 7;
  entry.scenario.prompt = 'The earlier attempt failed.';
  const before = structuredClone(entry);
  const markup = renderTrialDetails('/synthetic', entry, {
    evaluationId: 'synthetic-evaluation',
    candidateName: 'Inventory',
    interface: 'mcp',
    harnessLogo: '',
    trace: '<p>Recorded attempt 2</p>',
    attempts: [trial(), entry],
  });
  expect(markup).toMatch(/aria-label="Choose trial, current trial 7"/u);
  expect(markup).toMatch(/aria-label="Trial evidence"/u);
  expect(markup).toMatch(/Trial 7/u);
  expect(markup).toMatch(/The earlier attempt failed\./u);
  expect(markup).toMatch(/Recorded attempt 2/u);
  expect(entry).toStrictEqual(before);
});

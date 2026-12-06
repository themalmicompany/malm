import { expect, test } from 'vitest';
import { savedAnalysisSchema } from '@malm/eval-contracts';
import type { AnalystOutput } from '@malm/eval-contracts';
import { renderAnalysis } from './components/render-analysis.ts';

const ids = {
  analysis: '50000000-0000-4000-8000-000000000001',
  org: '50000000-0000-4000-8000-000000000002',
  evaluation: '50000000-0000-4000-8000-000000000003',
  execution: '50000000-0000-4000-8000-000000000004',
  source: '50000000-0000-4000-8000-000000000005',
};
const sourceSha = 'a'.repeat(64);
const checkpointSha = 'd'.repeat(64);

const evidence = [
  {
    id: 'e1',
    trial_id: 't1',
    grade_id: 'assess-1',
    origin: {
      org_id: ids.org,
      evaluation_id: ids.evaluation,
      execution_id: ids.execution,
      parent_request_id: ids.source,
      request_id: ids.source,
      trial_id: 't1',
      attempt: 2,
      checkpoint_sha256: checkpointSha,
      grading_checkpoint_sha256: null,
    },
    kind: 'trace',
    support: 'interaction',
    locator: 'step/1/chars/120',
    source_sha256: sourceSha,
    excerpt: '0123456789',
    truncated: false,
  },
  {
    id: 'e2',
    trial_id: 't1',
    grade_id: null,
    kind: 'feedback',
    support: 'agent_reported',
    locator: 'friction/0',
    source_sha256: 'b'.repeat(64),
    excerpt: 'Agent said it worked.',
    truncated: false,
  },
] as const;

const finding = (patch: { id: string; support: 'interaction' | 'agent_reported' }) => ({
  id: patch.id,
  title: `Finding ${patch.id}`,
  observation: 'A specific observed behavior.',
  significance: 'It matters for this task.',
  support: patch.support,
  attribution: 'interface' as const,
  trial_ids: ['t1'],
  evidence_ids: [patch.support === 'agent_reported' ? 'e2' : 'e1'],
  fact_ids: [],
  limitations: [],
});

const analysis = (patch: {
  findings: ReturnType<typeof finding>[];
  recommendations?: AnalystOutput['recommendations'];
}) =>
  savedAnalysisSchema.parse({
    analysis_id: ids.analysis,
    generated_at: '2026-01-01T00:00:00.000Z',
    source_sha256: sourceSha,
    settings_sha256: 'c'.repeat(64),
    reviewer: { coding_agent: 'codex', model: 'fixture-model' },
    status: 'completed',
    message: null,
    usage: {},
    facts: [],
    evidence,
    output: {
      findings: patch.findings,
      recommendations: patch.recommendations ?? [],
    },
  });

const render = (
  findings: ReturnType<typeof finding>[],
  recommendations: AnalystOutput['recommendations'] = [],
) => {
  const result = analysis({ findings, recommendations });
  return renderAnalysis(
    {
      execution_id: ids.execution,
      analysis: { status: 'ready', reason: null, result, last_attempt: null },
    },
    [],
  );
};

test('findings are split into supported and unverified agent feedback sections', () => {
  const rendered = render([
    finding({ id: 'F1', support: 'interaction' }),
    finding({ id: 'F2', support: 'agent_reported' }),
  ]);

  expect(rendered.panels).toContain('<h2>Supported findings</h2>');
  expect(rendered.panels).toContain('<h2>Agent feedback (unverified)</h2>');
  expect(rendered.panels.indexOf('Supported findings')).toBeLessThan(
    rendered.panels.indexOf('finding-F1'),
  );
  expect(rendered.panels.indexOf('finding-F1')).toBeLessThan(
    rendered.panels.indexOf('Agent feedback (unverified)'),
  );
  expect(rendered.panels.indexOf('Agent feedback (unverified)')).toBeLessThan(
    rendered.panels.indexOf('finding-F2'),
  );
});

test('an empty section is omitted', () => {
  const rendered = render([finding({ id: 'F1', support: 'interaction' })]);

  expect(rendered.panels).toContain('<h2>Supported findings</h2>');
  expect(rendered.panels).not.toContain('Agent feedback (unverified)');
});

test('recommendations are untested hypotheses, not suggested improvements', () => {
  const rendered = render(
    [finding({ id: 'F1', support: 'interaction' })],
    [
      {
        id: 'R1',
        title: 'Show the supported setup',
        finding_ids: ['F1'],
        kind: 'product_experiment',
        proposed_change: 'Print the supported setup in the error.',
        rationale: 'The agent should not need to search.',
        validation: 'Repeat the task and compare recovery steps.',
      },
    ],
  );

  expect(rendered.panels).toContain('Hypothesis <span class="analysis-status">Untested</span>');
  expect(rendered.panels).not.toContain('Suggested improvement');
  expect(rendered.panels).toContain('<strong>How to test</strong>');
});

test('no findings is explicit and announced', () => {
  const rendered = render([]);

  expect(rendered.panels).toContain('<h2>No findings</h2>');
  expect(rendered.panels).toContain(
    '<p role="status">The analyst recorded no supported findings for the analyzed trials.</p>',
  );
});

test('a citation names its exact source, locator span, attempt and hashes', () => {
  const rendered = render([finding({ id: 'F1', support: 'interaction' })]);

  expect(rendered.sources).toContain('<template id="analysis-source-e1">');
  expect(rendered.sources).toContain('step/1 characters 120–130');
  expect(rendered.sources).toContain('t1 / attempt 2 / assess-1');
  expect(rendered.sources).toContain(`Source SHA-256 <code>${sourceSha}</code>`);
  expect(rendered.sources).toContain(`checkpoint SHA-256 <code>${checkpointSha}</code>`);
  expect(rendered.sources).toContain('<pre>0123456789</pre>');
});

test('a bundle citation opens its own template with a View source button', () => {
  const rendered = render([finding({ id: 'F1', support: 'interaction' })]);

  expect(rendered.panels).toContain('data-analysis-evidence="e1"');
  expect(rendered.panels).toContain('data-open-attempt="t1"');
  expect(rendered.panels).toContain('>View source</button>');
  expect(rendered.panels).not.toContain('Trial detail unavailable.');
});

test('an execution report citation without a matching trial keeps the unavailable note', () => {
  const rendered = renderAnalysis(
    {
      execution_id: ids.execution,
      analysis: {
        status: 'ready',
        reason: null,
        result: analysis({ findings: [finding({ id: 'F1', support: 'interaction' })] }),
        last_attempt: null,
      },
    },
    [{ id: 'group-other', title: 'Other scenario', trials: [] }],
  );

  expect(rendered.panels).toContain('Trial detail unavailable.');
  expect(rendered.panels).not.toContain('>View source</button>');
});

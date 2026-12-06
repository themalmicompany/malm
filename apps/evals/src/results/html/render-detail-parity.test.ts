import { expect, test } from 'vitest';
import { renderTrialDetails } from './components/render-trial-details.ts';
import { trial } from './fixtures/render-trial-summary.fixture.ts';
import { reportHash, reportSourceSignature } from './state/report-state.ts';

test('attempt control exposes each recorded result for outcome styling', () => {
  for (const result of ['passed', 'failed', 'ungradable', 'error', 'not_graded'] as const) {
    const entry = trial();
    entry.result = result;
    const markup = renderTrialDetails('/synthetic', entry, {
      evaluationId: 'synthetic-evaluation',
      candidateName: 'Other candidate',
      interface: 'cli',
      harnessLogo: '',
      trace: '',
      attempts: [entry, { ...entry, trial: { ...entry.trial, trial_id: 'second-trial' } }],
    });
    expect(markup).toMatch(
      new RegExp(`class="attempt-picker"[\\s\\S]*?<button[^>]*data-result="${result}"`, 'u'),
    );
  }
});

test('reports with the retired rerun command are stale even when results did not change', () => {
  const previous = reportHash(
    JSON.stringify({ presentation_version: 16, analysis: null, status: 'completed', trials: [] }),
  );
  expect(reportSourceSignature('completed', [])).not.toBe(previous);
});

test('historical ChatGPT plan executions have no supported rerun path', () => {
  const context = {
    evaluationId: 'synthetic-evaluation',
    candidateName: 'Inventory',
    interface: 'mcp' as const,
    harnessLogo: '',
    trace: '',
  };
  const chatgpt = trial();
  chatgpt.auth_method = 'chatgpt-plan';
  const chatgptMarkup = renderTrialDetails('/synthetic', chatgpt, context);
  expect(chatgptMarkup).not.toMatch(
    /data-copy-rerun|Copy cell rerun command|class="rerun-action"|pnpm --filter|--claude-plan/u,
  );
  expect(chatgptMarkup).toContain('No supported rerun path exists for this plan.');
});

test('detail prompts render recorded Markdown without executing embedded HTML', () => {
  const entry = trial();
  entry.scenario.prompt = 'Inspect `other/path` and **explain**. <script>alert(1)</script>';
  const markup = renderTrialDetails('/synthetic', entry, {
    evaluationId: 'synthetic-evaluation',
    candidateName: 'Other candidate',
    interface: 'cli',
    harnessLogo: '',
    trace: '<p>Recorded trace</p>',
  });
  expect(markup).toMatch(/<code>other\/path<\/code>/u);
  expect(markup).toMatch(/<strong>explain<\/strong>/u);
  expect(markup).not.toMatch(/<script>/u);
  expect(markup).toMatch(/&lt;script&gt;/u);
});

test('detail trace has no grading accordion and interface experience has an associated tooltip', () => {
  const entry = trial();
  const markup = renderTrialDetails('/synthetic', entry, {
    evaluationId: 'synthetic-evaluation',
    candidateName: 'Other candidate',
    interface: 'mcp',
    harnessLogo: '',
    trace: '<p>Recorded trace</p>',
  });
  expect(markup).not.toMatch(/<details|Grading records/u);
  expect(markup).toMatch(/aria-label="About interface experience"/u);
  expect(markup).toMatch(/aria-describedby="synthetic-trial-experience-tip"/u);
  expect(markup).toMatch(/role="tooltip" id="synthetic-trial-experience-tip"/u);
});

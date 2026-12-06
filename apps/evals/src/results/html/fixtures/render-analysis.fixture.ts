import { expect } from 'vitest';
import { savedAnalysisSchema } from '@malm/eval-contracts';
import type { ReportExecution } from '../state/html-format.ts';
import { buildAnalysisFacts, buildAnalysisTakeaway } from '../../analysis/input/facts.ts';
import { validateAnalysis } from '../../analysis/input/validate.ts';

/** Synthetic content for design review and browser checks, never an analyst result. */
export const analysisPreview = (execution: ReportExecution): ReportExecution => {
  const passed = execution.trials[0];
  const failed = execution.trials[1];
  expect.assert(passed && failed);
  const result = savedAnalysisSchema.parse({
    analysis_id: 'b95d8648-e007-4e04-a03c-2907f4e0af57',
    generated_at: '2026-10-30T00:00:00.000Z',
    source_sha256: 'a'.repeat(64),
    settings_sha256: 'b'.repeat(64),
    reviewer: { coding_agent: 'codex', model: 'fixture-model' },
    status: 'completed',
    message: null,
    usage: {},
    facts: [
      ...buildAnalysisFacts(
        [passed, failed].map((entry) => ({ ...entry.trial, result: entry.result })),
      ),
      ...[passed, failed].flatMap((entry) =>
        buildAnalysisFacts([{ ...entry.trial, result: entry.result }]).map((fact) => ({
          ...fact,
          id: `${entry.result}-${fact.id}`,
        })),
      ),
    ],
    evidence: [
      {
        id: 'evidence-1',
        trial_id: failed.trial.trial_id,
        grade_id: null,
        kind: 'trace',
        support: 'interaction',
        locator: 'step/1',
        source_sha256: 'a'.repeat(64),
        excerpt:
          'Synthetic source: old SDK setup returned a type error; the agent inspected SDK source. <script>window.analysisCanary = true</script>',
        truncated: true,
      },
      {
        id: 'evidence-2',
        trial_id: failed.trial.trial_id,
        grade_id: null,
        kind: 'trace',
        support: 'interaction',
        locator: 'step/2',
        source_sha256: 'b'.repeat(64),
        excerpt:
          'Synthetic source: connect returned without a sign-in URL, preventing account connection.',
        truncated: false,
      },
      {
        id: 'evidence-3',
        trial_id: passed.trial.trial_id,
        grade_id: null,
        kind: 'feedback',
        support: 'agent_reported',
        locator: 'step/1',
        source_sha256: 'c'.repeat(64),
        excerpt: 'Synthetic source: the account tool returned the requested live account data.',
        truncated: false,
      },
      {
        id: 'evidence-4',
        trial_id: passed.trial.trial_id,
        grade_id: null,
        kind: 'feedback',
        support: 'agent_reported',
        locator: 'friction/0',
        source_sha256: 'd'.repeat(64),
        excerpt: 'Synthetic agent report: the connection command omitted a sign-in URL.',
        truncated: false,
      },
    ],
    output: {
      findings: [
        {
          id: 'F1',
          title: 'Old SDK setup gives no migration guidance',
          observation:
            'An agent used the old client setup, hit a type error, and inspected SDK source to recover.',
          significance:
            'The error gives no clear next step, so setup requires extra investigation.',
          support: 'interaction',
          attribution: 'interface',
          trial_ids: [failed.trial.trial_id],
          evidence_ids: ['evidence-1'],
          fact_ids: ['failed-fact-0-failed'],
          limitations: [
            'Synthetic example inspired by the SnapTrade report, not a verified finding from this execution.',
          ],
        },
        {
          id: 'F2',
          title: 'Account connection stops without a sign-in link',
          observation: 'The connect command returned without printing the URL needed to sign in.',
          significance: 'The agent could not continue the account connection.',
          support: 'interaction',
          attribution: 'interface',
          trial_ids: [failed.trial.trial_id, passed.trial.trial_id],
          evidence_ids: ['evidence-2', 'evidence-4'],
          fact_ids: ['fact-0-passed', 'fact-0-failed'],
          limitations: [
            'Synthetic example inspired by the SnapTrade report, not a verified finding from this execution.',
          ],
        },
        {
          id: 'F3',
          title: 'Live account data was accessible',
          observation: 'The agent retrieved the requested account data through the tool.',
          significance:
            'The existing account lookup supported this task without an extra data source.',
          support: 'agent_reported',
          attribution: 'interface',
          trial_ids: [passed.trial.trial_id],
          evidence_ids: ['evidence-3'],
          fact_ids: ['passed-fact-0-passed'],
          limitations: [
            'Synthetic success example; it does not establish reliability across other tasks.',
          ],
        },
      ],
      recommendations: [
        {
          id: 'R1',
          title: 'Show the current setup in the error',
          finding_ids: ['F1'],
          kind: 'product_experiment',
          proposed_change:
            'When the old setup fails, show the supported client setup and a migration link.',
          rationale: 'A specific recovery step could avoid searching through SDK source.',
          validation:
            'Repeat the setup task with the revised error and compare recovery steps and completion.',
        },
        {
          id: 'R2',
          title: 'Print the sign-in URL',
          finding_ids: ['F2'],
          kind: 'product_experiment',
          proposed_change: 'Return the sign-in URL in the connect command output before exiting.',
          rationale: 'The agent needs a usable link to continue the connection flow.',
          validation:
            'Repeat account connection and verify that the URL is present and the flow can continue.',
        },
      ],
    },
  });
  validateAnalysis(result.output, {
    trial_ids: execution.trials.map((entry) => entry.trial.trial_id),
    facts: result.facts,
    evidence: result.evidence,
  });
  return {
    ...execution,
    candidate: { ...execution.candidate, name: 'SnapTrade', version: 'Design preview' },
    takeaway: buildAnalysisTakeaway(
      execution.trials.map((entry) => ({ ...entry.trial, result: entry.result })),
    ),
    analysis: {
      status: 'ready',
      reason:
        'Synthetic design preview. Examples illustrate the layout, not analyst output or verified SnapTrade findings.',
      result,
      last_attempt: { analysis_id: result.analysis_id, status: result.status },
    },
  };
};

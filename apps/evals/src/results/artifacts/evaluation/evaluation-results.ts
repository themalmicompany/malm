import {
  type EvaluationResultsArtifact,
  evaluationResultsArtifactSchemaVersion,
  evaluationResultsArtifactSchema,
  type RunError,
} from '@malm/eval-contracts';
import type { EvaluationResults } from '../../read-results.ts';

const publicError = (error: RunError) => ({
  code: error.code,
  stage: error.stage,
  message: error.message,
  hint: error.hint,
});

export const toEvaluationResultsArtifact = (
  results: EvaluationResults,
  generatedAt: string,
  tracePaths: ReadonlyMap<string, string> = new Map(),
): EvaluationResultsArtifact => {
  const [execution] = results.executions;
  if (
    !execution ||
    results.executions.length !== 1 ||
    results.selection.scenario ||
    results.selection.trial
  ) {
    throw new Error('A result artifact requires one complete saved execution.');
  }

  return evaluationResultsArtifactSchema.parse({
    schema_version: evaluationResultsArtifactSchemaVersion,
    generated_at: generatedAt,
    evaluation_id: results.evaluation_id,
    execution: {
      execution_id: execution.execution_id,
      company: execution.company,
      status: execution.status,
      created_at: execution.created_at,
      finished_at: execution.finished_at,
      failure: execution.failure ? publicError(execution.failure) : null,
      finalization_errors: execution.finalization_errors.map(publicError),
      grading_errors: execution.grading_errors,
      interface: execution.interface,
      candidate: execution.candidate,
      summary: execution.summary,
      ...(execution.takeaway ? { takeaway: execution.takeaway } : {}),
      ...(execution.analysis ? { analysis: execution.analysis } : {}),
      coding_agents: execution.agents.map((agent) => ({
        coding_agent: agent.kind,
        model: agent.model,
        summary: agent.summary,
        auth_method: agent.auth_method,
      })),
      scenarios: execution.trials
        .map(({ scenario }) => ({ id: scenario.id, task: scenario.prompt }))
        .filter((scenario, index, all) => all.findIndex(({ id }) => id === scenario.id) === index),
      trials: execution.trials.map((entry) => ({
        trial_id: entry.trial.trial_id,
        attempt: entry.trial.attempt,
        scenario_id: entry.trial.scenario_id,
        repetition: entry.trial.repetition,
        execution_status: entry.trial.status,
        ...(entry.trial.started_at ? { started_at: entry.trial.started_at } : {}),
        ...(entry.trial.finished_at ? { finished_at: entry.trial.finished_at } : {}),
        coding_agent: entry.coding_agent.kind,
        model: entry.coding_agent.model,
        auth_method: entry.auth_method,
        ...(entry.trial.observed_coding_agent_version
          ? { coding_agent_version: entry.trial.observed_coding_agent_version }
          : {}),
        result: entry.result,
        grade_status: entry.grade_status,
        ...(entry.interruption ? { interruption: publicError(entry.interruption) } : {}),
        judging: entry.judging,
        ...(entry.grade?.grading_policy
          ? {
              grading: {
                policy: entry.grade.grading_policy,
                task_execution_id: entry.grade.basis?.task_execution_id ?? null,
                task_outcome: entry.grade.basis?.task_outcome ?? null,
                evidence_sha256: entry.grade.basis?.evidence?.sha256 ?? null,
                checks_sha256: entry.grade.basis?.checks?.sha256 ?? null,
              },
            }
          : {}),
        trace: tracePaths.has(entry.trial.trial_id)
          ? { status: 'available', path: tracePaths.get(entry.trial.trial_id) }
          : { status: 'unavailable' },
        findings:
          entry.grade?.checks.findings.map(({ requirement_id, verdict, explanation }) => ({
            requirement_id,
            verdict,
            explanation,
          })) ?? [],
        reviews:
          entry.grade?.reviews.map((review) => ({
            expectation_id: review.expectation_id,
            grade: review.grade,
            explanation: review.explanation,
            supporting_interaction: review.supporting_interaction,
            attribution: review.attribution,
            judgment: review.judgment
              ? {
                  judgment_id: review.judgment.judgment_id,
                  attempt_id: review.judgment.attempt_id,
                  sha256: review.judgment.sha256,
                }
              : null,
          })) ?? [],
        limitations: entry.grade?.limitations ?? [],
        feedback:
          'debrief' in entry.evidence && entry.evidence.debrief.status === 'available'
            ? {
                attribution: entry.evidence.debrief.attribution,
                interface_usage: entry.evidence.debrief.data.interface_usage,
                friction: entry.evidence.debrief.data.friction,
                helpful: entry.evidence.debrief.data.helpful,
              }
            : null,
      })),
    },
    report: 'report.html',
  });
};

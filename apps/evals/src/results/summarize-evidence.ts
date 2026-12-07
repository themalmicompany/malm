import type { HarborResult } from '../evidence/harbor/schemas/result.schema.ts';
import type { TrialEvidence } from './summarize-evidence.schema.ts';

const summarizeFailure = (failure: HarborResult['exception_info']) => {
  if (!failure) {
    return null;
  }
  // Harbor's process exception embeds the command and captured stdout/stderr.
  // Keep that raw diagnostic in result.json rather than repeating it in results.
  const creditFailure = /credit balance is too low|insufficient balance/iu.test(
    failure.exception_message ?? '',
  );
  const message = creditFailure
    ? 'The model provider rejected this trial because the available credit balance was too low.'
    : failure.exception_type === 'NonZeroAgentExitCodeError'
      ? 'The agent exited with an error. Inspect the linked runtime result and agent logs for the provider, model or runtime error before retrying.'
      : failure.exception_message?.split('\n')[0]?.slice(0, 300);
  return {
    exception_type: failure.exception_type,
    exception_message:
      message ?? 'No explanation was recorded. Inspect the linked runtime result for details.',
  };
};

const summarizeStep = (result: HarborResult | undefined, name: string) => {
  const step = result?.step_results?.find((entry) => entry.step_name === name);
  if (!step) {
    return null;
  }
  const timing = step.agent_execution;
  const elapsed = timing?.finished_at
    ? (Date.parse(timing.finished_at) - Date.parse(timing.started_at)) / 1000
    : NaN;
  return {
    started_at: timing?.started_at ?? null,
    finished_at: timing?.finished_at ?? null,
    // Missing, unfinished or invalid timestamps cannot establish a duration.
    duration_seconds: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
    usage: {
      input_tokens: step.agent_result?.n_input_tokens ?? null,
      cache_tokens: step.agent_result?.n_cache_tokens ?? null,
      output_tokens: step.agent_result?.n_output_tokens ?? null,
      cost_usd: step.agent_result?.cost_usd ?? null,
    },
    failure: summarizeFailure(step.exception_info),
  };
};

export const summarizeEvidence = (evidence: TrialEvidence) => {
  const harbor = evidence.harbor;
  const result =
    !('reason' in harbor) && harbor.result.status === 'available' ? harbor.result.data : undefined;
  const stepFailure = result?.step_results?.find((step) => step.exception_info)?.exception_info;
  return {
    preparation: evidence.preparation,
    harbor:
      'reason' in harbor
        ? harbor
        : {
            status: harbor.result.status,
            result: harbor.result.path,
            reason: harbor.result.status === 'available' ? null : harbor.result.reason,
            failure: summarizeFailure(result?.exception_info ?? stepFailure ?? null),
            task_history: {
              status: harbor.taskTrajectory.status,
              path: harbor.taskTrajectory.path,
              reason:
                harbor.taskTrajectory.status === 'available' ? null : harbor.taskTrajectory.reason,
            },
            warnings:
              harbor.taskTrajectory.status === 'available' ||
              harbor.taskTrajectory.status === 'pending'
                ? []
                : [
                    `Supporting task history is ${harbor.taskTrajectory.reason}. Any saved grade has not been recalculated. Restore the linked evidence or explicitly regrade to reassess the available evidence.`,
                  ],
            steps: {
              task: summarizeStep(result, 'task'),
              debrief: summarizeStep(result, 'debrief'),
            },
            references: harbor.references,
            coverage: harbor.coverage,
            artifacts: [harbor.taskArtifacts, harbor.debriefArtifacts].map((source) =>
              source.status === 'available'
                ? {
                    status: source.status,
                    path: source.path,
                    collected: source.data.filter((item) => item.status === 'ok').length,
                    empty: source.data.filter((item) => item.status === 'empty').length,
                    failed: source.data.filter((item) => item.status === 'failed').length,
                    skipped: source.data.filter((item) => item.status === 'skipped').length,
                  }
                : source,
            ),
          },
    ...('debrief' in evidence ? { debrief: evidence.debrief } : {}),
  };
};

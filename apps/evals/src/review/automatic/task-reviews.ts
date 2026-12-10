import { v4 as randomUUID } from 'uuid';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  taskEvidenceHandoffSchema,
  type AutomaticJudgmentState,
  type TrialRecord,
} from '@malm/eval-contracts';
import type { EvalRunRecord } from '../../storage/execution-storage.ts';
import { readTrialRecords } from '../../storage/trial-storage.ts';
import { selectReviewers } from '../../grading/review/reviewer-policy.ts';
import { reviewerSecrets } from '../reviewer-access.ts';
import { createDiagnosticRedactor } from '../../evidence/utils/diagnostic-redactor.ts';
import { captureTaskSnapshot } from './capture-task-snapshot.ts';
import type { HostRequest } from './host-request.schema.ts';
import { saveAutomaticReviewState } from './save-state.ts';
import { freezeIndependentChecks } from '../../grading/independent/freeze-checks.ts';
import { gradeIndependentTrial } from '../../grading/independent/grade-independent-trial.ts';

// Keep the cause only once secrets are known, so it can be redacted.
const snapshotError = (error: unknown, redact: ((value: string) => string) | undefined) =>
  `The task snapshot could not be finalized. No reviewer was launched.${
    redact && error instanceof Error ? ` Cause: ${redact(error.message)}` : ''
  }`;

/** Seal each task once and retain all asynchronous review work until the caller drains it. */
export const createTaskReviewQueue = (input: {
  run: { directory: string; record: EvalRunRecord };
  concurrency: number;
  environment: NodeJS.ProcessEnv;
  secrets?: string[];
  signal: AbortSignal;
  capture: (trial: TrialRecord) => Promise<void>;
}) => {
  const { run, signal } = input;
  const errors: string[] = [];
  const handoffs = new Map<string, Promise<void>>();
  const capture = async (
    event: Extract<HostRequest, { event: 'task_evidence_ready' }>,
    trial: TrialRecord,
  ) => {
    const scenario = run.record.config.scenarios.find((entry) => entry.id === trial.scenario_id);
    const task = run.record.config.agents[trial.coding_agent_index];
    if (!scenario || !task || !trial.harbor_directory) {
      throw new Error('The task handoff is incomplete.');
    }
    const selection = {
      ...run,
      config: {
        ...run.record.config,
        ...run.record.reviewer_config,
        env: { ...run.record.config.env, ...run.record.reviewer_config?.env },
      },
      concurrency: input.concurrency,
      reviews: (scenario.expectations ?? []).map((expectation) => ({
        trial,
        expectation,
        reviewers: selectReviewers(
          run.record.reviewer_config?.agents ?? run.record.config.agents,
          task,
          {},
        ),
      })),
    };
    const state: AutomaticJudgmentState = {
      version: 1,
      execution_id: run.record.execution_id,
      trial_id: trial.trial_id,
      task_execution_id: event.harbor_trial_id,
      policy_version: 'independent-v1',
      advisory: false,
      status: 'capturing',
      task_finished_at: event.timestamp,
      evidence_ready_at: null,
      queued_at: null,
      started_at: null,
      finished_at: null,
      snapshot: null,
      error: null,
      reviews: selection.reviews.map(({ expectation }) => ({
        expectation_id: expectation.id,
        status: 'queued',
        attempt_id: null,
        path: null,
      })),
    };
    const path = join(
      run.directory,
      'judgments',
      trial.trial_id,
      'executions',
      event.harbor_trial_id,
      'state.json',
    );
    let writing = Promise.resolve();
    const persist = () => {
      const copy = structuredClone(state);
      writing = writing.then(async () => {
        await saveAutomaticReviewState(path, copy);
        const current = (await readTrialRecords(run.directory)).find(
          (entry) => entry.trial_id === trial.trial_id,
        );
        if (current?.harbor_trial_id === event.harbor_trial_id) {
          await gradeIndependentTrial(run.directory, run.record, current);
        }
      });
      return writing;
    };
    await persist();
    let redact: ((value: string) => string) | undefined;
    try {
      const gaps: string[] = [];
      if (event.outcome === 'cancelled') {
        gaps.push('Task execution was cancelled; retained task history is an interrupted prefix.');
      }
      try {
        await input.capture(trial);
      } catch {
        gaps.push('The task recorder did not acknowledge its drain. Capture may be incomplete.');
      }
      const outcome = taskEvidenceHandoffSchema.parse({
        version: 1,
        execution_id: run.record.execution_id,
        trial_id: trial.trial_id,
        task_execution_id: event.harbor_trial_id,
        task_finished_at: event.timestamp,
        outcome: event.outcome,
        capture_gaps: gaps,
        step_result: event.step_result,
      });
      const outcomePath = join(trial.harbor_directory, 'steps/task/malm-outcome.json');
      const temporary = `${outcomePath}.${randomUUID()}.pending`;
      await mkdir(join(trial.harbor_directory, 'steps/task'), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(outcome), { flag: 'wx', mode: 0o600 });
      await rename(temporary, outcomePath);
      const secrets = [
        ...(input.secrets ?? []),
        ...(await reviewerSecrets(selection, input.environment)),
      ];
      redact = createDiagnosticRedactor(secrets, 'structured');
      const { snapshot } = await captureTaskSnapshot(
        selection,
        secrets,
        redact,
        signal,
        event,
        trial.trial_id,
      );
      state.snapshot = {
        path: relative(run.directory, snapshot.directory),
        sha256: snapshot.sha256,
      };
      state.evidence_ready_at = new Date().toISOString();
      if (event.outcome === 'cancelled') {
        state.status = 'cancelled';
        state.finished_at = state.evidence_ready_at;
        state.reviews = state.reviews.map((review) => ({ ...review, status: 'cancelled' }));
        await persist();
        return;
      }
      state.checks = await freezeIndependentChecks({
        directory: run.directory,
        run: run.record,
        trial,
        snapshot,
        outputPath: join(path, '../checks.json'),
        redact,
      });
      state.queued_at = state.evidence_ready_at;
      state.status = 'queued';
      await persist();
      if (!selection.reviews.length) {
        state.status = 'completed';
        state.finished_at = new Date().toISOString();
        await persist();
      }
    } catch (error) {
      state.status = signal.aborted ? 'cancelled' : 'error';
      state.finished_at = new Date().toISOString();
      state.error = snapshotError(error, redact);
      errors.push(`${trial.trial_id}: ${state.error}`);
      await persist();
    }
  };
  return {
    ready: async (
      event: Extract<HostRequest, { event: 'task_evidence_ready' }>,
      trial: TrialRecord,
    ) => {
      let ready = handoffs.get(event.harbor_trial_id);
      if (!ready) {
        ready = capture(event, trial);
        handoffs.set(event.harbor_trial_id, ready);
      }
      await ready;
    },
    settle: async () => {
      const captured = await Promise.allSettled(handoffs.values());
      if (captured.some((entry) => entry.status === 'rejected')) {
        errors.push(
          'Automatic review state could not be persisted; inspect the retained revisions.',
        );
      }
      return errors;
    },
  };
};
